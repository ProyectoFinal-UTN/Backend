import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import request from "supertest";
import { eq, inArray, like } from "drizzle-orm";
import { app } from "../src/app.js";
import { cerrarConexion, db } from "../src/db/client.js";
import {
  comercio,
  member,
  movimiento,
  organization,
  producto,
  user,
} from "../src/db/schema.js";
import {
  ALCANCE_STOCK_ACTUAL,
  DIAS_MAXIMOS,
  LIMITE_MAS_VENDIDOS,
  LIMITE_PROVEEDORES,
  limpiarCacheDeKpis,
} from "../src/services/kpis.service.js";
import {
  ALCANCE_PERIODO,
  INDICADORES,
} from "../src/services/kpisDetalle.service.js";
import { LIMITE_HISTORIAL_MAXIMO } from "../src/services/movimientos.service.js";

/**
 * Test de integracion de HU-24 (detalle de un indicador).
 *
 * Archivo propio y no dentro de tests/kpis.test.js a proposito: el fixture de
 * HU-22 ya esta al borde de su timeout, y agregarle productos y proveedores
 * para forzar el truncado del panel reventaria el `beforeAll` de esa HU y no
 * los tests de esta.
 *
 * Lo que cubre, que es el criterio de SCRUM-148:
 *
 * 1. Coincidencia con el KPI de origen, en los dos sentidos: `total` contra el
 *    bloque del panel, y la suma de `items` de todas las paginas contra
 *    `total`.
 * 2. Que el detalle muestre lo que el panel esconde en `otros`.
 * 3. Paginacion, errores, bordes y aislamiento por `comercio_id`.
 */

const SUFIJO = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const correo = (etiqueta) => `test-hu24-${etiqueta}-${SUFIJO}@test.local`;
const PASSWORD = "unaClaveSegura123";

const DIA_MS = 24 * 60 * 60 * 1000;
const haceDias = (dias) => new Date(Date.now() - dias * DIA_MS);

/** El fixture crea 9 productos y 10 proveedores: no entra en los 30 s. */
const TIMEOUT_FIXTURE = 240000;

let contadorCodigo = 0;
function codigoBarras() {
  contadorCodigo += 1;
  return `77924${Date.now().toString().slice(-5)}${contadorCodigo}`.slice(0, 13);
}

async function registrarComercio(etiqueta) {
  const email = correo(etiqueta);

  const respuesta = await request(app)
    .post("/api/auth/sign-up/email")
    .send({ name: `Usuario ${etiqueta}`, email, password: PASSWORD });

  expect(respuesta.status).toBe(200);

  const cookie = (respuesta.headers["set-cookie"] ?? [])
    .map((c) => c.split(";")[0])
    .join("; ");

  return { email, cookie };
}

async function crearProducto(cookie, nombre, stockActual, umbralMinimo, ubicacionId) {
  const respuesta = await request(app)
    .post("/api/productos")
    .set("Cookie", cookie)
    .send({
      nombre,
      codigoBarras: codigoBarras(),
      categoria: "Almacén",
      unidadMedida: "unidad",
      umbralMinimo,
      stockActual,
      ...(ubicacionId ? { ubicacionId } : {}),
    });

  expect(respuesta.status).toBe(201);
  return respuesta.body;
}

async function crearProveedor(cookie, nombre) {
  const respuesta = await request(app)
    .post("/api/proveedores")
    .set("Cookie", cookie)
    .send({ nombre });

  expect(respuesta.status).toBe(201);
  return respuesta.body.id;
}

async function crearUbicacion(cookie, nombre) {
  const respuesta = await request(app)
    .post("/api/ubicaciones")
    .set("Cookie", cookie)
    .send({ nombre });

  expect(respuesta.status).toBe(201);
  return respuesta.body.id;
}

async function registrarMovimiento(cookie, datos) {
  const respuesta = await request(app)
    .post("/api/movimientos")
    .set("Cookie", cookie)
    .send(datos);

  expect(respuesta.status).toBe(201);
  return respuesta.body.movimiento;
}

/** El panel, que es contra lo que tiene que cerrar todo. */
function panel(cookie, query = {}) {
  return request(app).get("/api/kpis").query(query).set("Cookie", cookie);
}

/** El detalle de un indicador. */
function detalle(cookie, indicador, query = {}) {
  return request(app)
    .get(`/api/kpis/${indicador}/detalle`)
    .query(query)
    .set("Cookie", cookie);
}

/**
 * Recorre TODAS las paginas del detalle y devuelve los items juntos.
 *
 * Con un limite chico a proposito, para que la suma del desglose se pruebe
 * atravesando paginas y no sobre una sola. Si el orden no fuera estable, una
 * fila se repetiria o se saltearia y los totales no cerrarian.
 */
async function todosLosItems(cookie, indicador, query = {}, limite = 3) {
  const primera = await detalle(cookie, indicador, { ...query, limite });
  expect(primera.status).toBe(200);

  const items = [...primera.body.items];
  const { totalPaginas } = primera.body.paginacion;

  for (let pagina = 2; pagina <= totalPaginas; pagina += 1) {
    const siguiente = await detalle(cookie, indicador, {
      ...query,
      limite,
      pagina,
    });
    expect(siguiente.status).toBe(200);
    items.push(...siguiente.body.items);
  }

  expect(items).toHaveLength(primera.body.paginacion.total);

  return { items, cuerpo: primera.body };
}

const sumar = (lista, campo) =>
  lista.reduce((suma, item) => suma + item[campo], 0);

let comercioA;
let comercioB;

const a = {};

/**
 * El libro del comercio A.
 *
 * NUEVE productos y DIEZ proveedores, mas de los que el panel muestra
 * (`masVendidos` trae 5, `proveedores` trae 8): sin pasarse de esos topes no se
 * podria probar que el detalle muestra justo lo que el panel esconde en
 * `otros`, que es el valor de usuario de la HU.
 *
 *   producto  umbral  stock  venta en ventana   estado final
 *   p1        10      100    -20                normal
 *   p2        10      100    -16                normal
 *   p3        10      100    -12                normal
 *   p4        10      100    -8                 normal
 *   p5        10      100    -4                 normal
 *   p6        10      100    -2 (hace 40 dias)  normal
 *   p7        50       30    ninguna            bajo umbral, y sin ventas
 *                                               (created_at corrido a 70 dias)
 *   p8         0        5    -5                 sin stock
 *   p9         0        0    recibe las compras normal
 *
 * Las once compras van todas a p9 y a la ubicacion Deposito, para que el eje de
 * ubicacion tenga dos lados que no se mezclan: todo lo demas esta en Principal.
 *
 *   proveedor  unidades        proveedor  unidades
 *   v1         100             v6          50
 *   v2          90             v7          40
 *   v3          80             v8          30
 *   v4          70             v9          20   <- el panel lo esconde en otros
 *   v5          60             v10         10   <- idem
 *   (sin proveedor)             7               <- el panel lo informa aparte
 *
 * Con la ventana por defecto (30 dias), la venta de p6 queda AFUERA, asi que:
 *   rotacion: 6 ventas, 65 unidades, 6 productos con ventas
 * Con 60 dias entra, y son 7 ventas y 67 unidades.
 *
 * Los numeros absolutos se afirman solo donde aportan; el grueso de los tests
 * compara los dos endpoints entre si, que es el contrato que hay que sostener.
 */
beforeAll(async () => {
  limpiarCacheDeKpis();

  [comercioA, comercioB] = await Promise.all([
    registrarComercio("a"),
    registrarComercio("b"),
  ]);

  const { cookie } = comercioA;

  // p1 primero y solo: su alta crea la ubicacion "Principal", y de ahi sale el
  // id con el que se crea todo lo demas. Sin pasarlo explicito, altas
  // sucesivas podrian caer en ubicaciones distintas en cuanto haya dos (ver
  // `resolverUbicacionParaAlta` en productos.service.js).
  a.p1 = await crearProducto(cookie, "Producto 1", 100, 10);
  a.principalId = a.p1.stock.ubicacionId;

  const enPrincipal = { ubicacionId: a.principalId };

  a.p2 = await crearProducto(cookie, "Producto 2", 100, 10, a.principalId);
  a.p3 = await crearProducto(cookie, "Producto 3", 100, 10, a.principalId);
  a.p4 = await crearProducto(cookie, "Producto 4", 100, 10, a.principalId);
  a.p5 = await crearProducto(cookie, "Producto 5", 100, 10, a.principalId);
  a.p6 = await crearProducto(cookie, "Producto 6", 100, 10, a.principalId);
  a.p7 = await crearProducto(cookie, "Producto 7", 30, 50, a.principalId);
  a.p8 = await crearProducto(cookie, "Producto 8", 5, 0, a.principalId);
  a.p9 = await crearProducto(cookie, "Producto 9", 0, 0, a.principalId);

  a.depositoId = await crearUbicacion(cookie, "Depósito");

  // p10 existe para un caso puntual: un producto REPARTIDO entre dos
  // ubicaciones, donde el saldo local cruza el umbral y el global no. Global
  // 100 (60 en Principal + 40 en Deposito) contra un umbral de 50, asi que es
  // `normal`; mirando solo el Deposito (40) parece `bajoUmbral`. Es la unica
  // forma de probar que el cubo se calcula sobre el saldo del PRODUCTO y no
  // sobre el del estante.
  a.p10 = await crearProducto(cookie, "Producto 10", 60, 50, a.principalId);
  await registrarMovimiento(cookie, {
    productoId: a.p10.id,
    tipo: "ajuste",
    // `ajuste` es el unico tipo que va para los dos lados, asi que exige el
    // sentido explicito (ver validarDatosMovimiento en movimientos.service.js).
    sentido: "entrada",
    cantidad: 40,
    motivo: "Reparto a Depósito para el fixture",
    ubicacionId: a.depositoId,
  });

  // Las compras: una por proveedor, con unidades decrecientes para que el
  // ranking sea inequivoco y el tope de 8 del panel corte en un lugar conocido.
  const unidadesPorProveedor = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10];
  a.proveedores = [];

  for (const [indice, unidades] of unidadesPorProveedor.entries()) {
    const nombre = `Proveedor ${String(indice + 1).padStart(2, "0")}`;
    const id = await crearProveedor(cookie, nombre);
    a.proveedores.push({ id, nombre, unidades });

    await registrarMovimiento(cookie, {
      productoId: a.p9.id,
      tipo: "compra",
      cantidad: unidades,
      proveedorId: id,
      ubicacionId: a.depositoId,
    });
  }

  // `proveedorId` es opcional en las compras (HU-13): esta es la que el panel
  // informa en `sinProveedor` y el detalle trae como fila con proveedor nulo.
  await registrarMovimiento(cookie, {
    productoId: a.p9.id,
    tipo: "compra",
    cantidad: 7,
    ubicacionId: a.depositoId,
  });

  // Las ventas, en Principal.
  for (const [prod, cantidad] of [
    [a.p1, 20],
    [a.p2, 16],
    [a.p3, 12],
    [a.p4, 8],
    [a.p8, 5],
  ]) {
    await registrarMovimiento(cookie, {
      productoId: prod.id,
      tipo: "venta",
      cantidad,
      ...enPrincipal,
    });
  }

  // La de p5 aparte: su id lo usa el ultimo test, el que deja constancia de
  // que correr fechas a mano no mueve la huella de la cache.
  const ventaDeP5 = await registrarMovimiento(cookie, {
    productoId: a.p5.id,
    tipo: "venta",
    cantidad: 4,
    ...enPrincipal,
  });
  a.ventaParaMover = ventaDeP5.id;

  const ventaVieja = await registrarMovimiento(cookie, {
    productoId: a.p6.id,
    tipo: "venta",
    cantidad: 2,
    ...enPrincipal,
  });

  // La app nunca edita el libro: correr fechas es fixture, igual que en
  // tests/kpis.test.js. Es la unica forma de tener movimientos en el pasado,
  // porque `movimiento.fecha` es `defaultNow()` y el POST no acepta fecha.
  await db
    .update(movimiento)
    .set({ fecha: haceDias(40) })
    .where(eq(movimiento.id, ventaVieja.id));

  // Para que p7 cuente en `productosSinVentas`, que solo mira los productos
  // que ya existian al empezar la ventana.
  await db
    .update(producto)
    .set({ createdAt: haceDias(70) })
    .where(eq(producto.id, a.p7.id));

  // --- Comercio B: actividad propia que A no tiene que ver ----------------
  const deB = await crearProducto(comercioB.cookie, "Producto de B", 500, 1);
  const proveedorDeB = await crearProveedor(comercioB.cookie, "Proveedor de B");

  await registrarMovimiento(comercioB.cookie, {
    productoId: deB.id,
    tipo: "compra",
    cantidad: 333,
    proveedorId: proveedorDeB,
    ubicacionId: deB.stock.ubicacionId,
  });
  await registrarMovimiento(comercioB.cookie, {
    productoId: deB.id,
    tipo: "venta",
    cantidad: 111,
    ubicacionId: deB.stock.ubicacionId,
  });

  // Correr fechas con un UPDATE directo NO mueve la huella de la cache, porque
  // la huella no mira `movimiento` (se apoya en que todo movimiento toque
  // `stock`). Sin esto, el panel podria servir numeros calculados antes de
  // correr la venta vieja. Es un artefacto del fixture, no del producto.
  limpiarCacheDeKpis();
}, TIMEOUT_FIXTURE);

/**
 * Mismo teardown que tests/kpis.test.js, y por el mismo motivo.
 *
 * Borra el `comercio`, y de ahi en adelante lo hace la base: productos, stock,
 * proveedores, ubicaciones y el libro cuelgan de `comercio_id` con `cascade`.
 * El comercio va ANTES que el usuario porque `movimiento.usuario_id` es
 * `restrict`: con el usuario borrado primero, el libro bloquearia el borrado.
 */
afterAll(async () => {
  const patron = `test-hu24-%-${SUFIJO}@test.local`;

  const creadas = await db
    .select({ organizationId: member.organizationId })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(like(user.email, patron));

  const ids = creadas.map((fila) => fila.organizationId);

  if (ids.length > 0) {
    await db.delete(comercio).where(inArray(comercio.organizationId, ids));
  }

  await db.delete(user).where(like(user.email, patron));

  if (ids.length > 0) {
    await db.delete(organization).where(inArray(organization.id, ids));
  }

  await cerrarConexion();
}, TIMEOUT_FIXTURE);

/* =========================================================================
 * 1. El contrato de SCRUM-148: el detalle coincide con el KPI de origen
 * ======================================================================= */

describe("el detalle coincide con el valor del KPI de origen", () => {
  test("stock: los seis numeros del bloque", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "stock");

    expect(respuesta.status).toBe(200);

    const { total } = respuesta.body;

    expect(total.productos).toBe(kpis.stock.productos);
    expect(total.unidades).toBe(kpis.stock.unidades);
    expect(total.sinStock).toBe(kpis.stock.sinStock);
    expect(total.bajoUmbral).toBe(kpis.stock.bajoUmbral);
    expect(total.normal).toBe(kpis.stock.normal);
    expect(total.productosSinVentas).toBe(kpis.stock.productosSinVentas);

    // Y los numeros del fixture, para que el test falle tambien si los DOS
    // endpoints se equivocaran igual.
    expect(total.productos).toBe(10);
    expect(total.sinStock).toBe(1);
    expect(total.bajoUmbral).toBe(1);
    expect(total.normal).toBe(8);
    expect(total.productosSinVentas).toBe(1);
  });

  test("rotacion: ventas y unidades vendidas del bloque", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "rotacion");

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.total.ventas).toBe(kpis.rotacion.ventas);
    expect(respuesta.body.total.unidadesVendidas).toBe(
      kpis.rotacion.unidadesVendidas,
    );

    expect(respuesta.body.total.ventas).toBe(6);
    expect(respuesta.body.total.unidadesVendidas).toBe(65);
  });

  test("comprasPorProveedor: compras, unidades y proveedores del bloque", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor");

    expect(respuesta.status).toBe(200);

    const { total } = respuesta.body;
    const bloque = kpis.comprasPorProveedor;

    expect(total.compras).toBe(bloque.compras);
    expect(total.unidades).toBe(bloque.unidades);
    expect(total.proveedoresConCompras).toBe(bloque.proveedoresConCompras);
    expect(total.sinProveedor).toEqual(bloque.sinProveedor);

    expect(total.compras).toBe(11);
    expect(total.unidades).toBe(557);
    expect(total.proveedoresConCompras).toBe(10);
    expect(total.sinProveedor).toEqual({ compras: 1, unidades: 7 });
  });

  /**
   * La garantia ABSOLUTA del contrato: la suma del desglose es el total.
   *
   * Con un limite de 3 a proposito, para que la suma atraviese paginas. Si el
   * orden no fuera estable —sin el desempate por id—, alguna fila se repetiria
   * o se saltearia y la suma no cerraria.
   */
  test("stock: las filas suman las unidades, y son tantas como productos", async () => {
    limpiarCacheDeKpis();

    const { items, cuerpo } = await todosLosItems(comercioA.cookie, "stock");

    expect(items).toHaveLength(cuerpo.total.productos);
    expect(sumar(items, "cantidad")).toBe(cuerpo.total.unidades);
  });

  test("rotacion: las filas suman las ventas y las unidades vendidas", async () => {
    limpiarCacheDeKpis();

    const { items, cuerpo } = await todosLosItems(comercioA.cookie, "rotacion");

    expect(sumar(items, "ventas")).toBe(cuerpo.total.ventas);
    expect(sumar(items, "unidadesVendidas")).toBe(
      cuerpo.total.unidadesVendidas,
    );
    expect(items).toHaveLength(cuerpo.total.productos);
  });

  test("comprasPorProveedor: las filas suman las compras y las unidades", async () => {
    limpiarCacheDeKpis();

    const { items, cuerpo } = await todosLosItems(
      comercioA.cookie,
      "comprasPorProveedor",
    );

    // Incluye la fila sin proveedor, que es lo que hace que cierre contra el
    // total: el panel la informa aparte en `sinProveedor`.
    expect(sumar(items, "compras")).toBe(cuerpo.total.compras);
    expect(sumar(items, "unidades")).toBe(cuerpo.total.unidades);
  });

  test("coinciden tambien sobre un periodo historico, no solo el de hoy", async () => {
    limpiarCacheDeKpis();

    // 60 dias mete la venta vieja de p6, que la ventana por defecto deja
    // afuera: si el detalle no siguiera al periodo, aca se separarian.
    const query = { dias: 60 };

    const { body: kpis } = await panel(comercioA.cookie, query);
    const respuesta = await detalle(comercioA.cookie, "rotacion", query);

    expect(respuesta.body.total.ventas).toBe(kpis.rotacion.ventas);
    expect(respuesta.body.total.unidadesVendidas).toBe(
      kpis.rotacion.unidadesVendidas,
    );

    expect(respuesta.body.total.ventas).toBe(7);
    expect(respuesta.body.total.unidadesVendidas).toBe(67);
  });

  test("coinciden con un rango absoluto de fechas", async () => {
    limpiarCacheDeKpis();

    const query = {
      desde: haceDias(50).toISOString(),
      hasta: new Date().toISOString(),
    };

    const { body: kpis } = await panel(comercioA.cookie, query);
    const respuesta = await detalle(
      comercioA.cookie,
      "comprasPorProveedor",
      query,
    );

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.total.compras).toBe(
      kpis.comprasPorProveedor.compras,
    );
    expect(respuesta.body.total.unidades).toBe(
      kpis.comprasPorProveedor.unidades,
    );
  });
});

/* =========================================================================
 * 2. El detalle muestra lo que el panel esconde
 * ======================================================================= */

describe("el detalle muestra lo que el panel esconde", () => {
  test("la pagina 1 de rotacion arranca con los mas vendidos del panel", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "rotacion", {
      limite: LIMITE_MAS_VENDIDOS,
    });

    expect(kpis.rotacion.masVendidos).toHaveLength(LIMITE_MAS_VENDIDOS);
    expect(respuesta.body.items.map((item) => item.producto.id)).toEqual(
      kpis.rotacion.masVendidos.map((fila) => fila.producto.id),
    );
    // Y las mismas columnas, no solo el mismo orden.
    expect(respuesta.body.items[0]).toEqual({
      producto: kpis.rotacion.masVendidos[0].producto,
      ventas: kpis.rotacion.masVendidos[0].ventas,
      unidadesVendidas: kpis.rotacion.masVendidos[0].unidadesVendidas,
      stockActual: kpis.rotacion.masVendidos[0].stockActual,
      diasDeCobertura: kpis.rotacion.masVendidos[0].diasDeCobertura,
    });
  });

  test("rotacion devuelve los productos que no entran en los mas vendidos", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const { items } = await todosLosItems(comercioA.cookie, "rotacion");

    const enElPanel = kpis.rotacion.masVendidos.map((f) => f.producto.id);
    const escondidos = items
      .map((item) => item.producto.id)
      .filter((id) => !enElPanel.includes(id));

    // p5 (4 unidades) queda afuera del top 5 del panel y aca aparece.
    expect(escondidos).toContain(a.p5.id);
    expect(items).toHaveLength(6);
  });

  test("la pagina 1 de compras arranca con los proveedores del panel", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor", {
      limite: LIMITE_PROVEEDORES,
    });

    expect(kpis.comprasPorProveedor.proveedores).toHaveLength(
      LIMITE_PROVEEDORES,
    );
    expect(respuesta.body.items.map((item) => item.proveedor.id)).toEqual(
      kpis.comprasPorProveedor.proveedores.map((fila) => fila.proveedor.id),
    );
  });

  test("lo que el panel suma en `otros` se ve fila por fila", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const { items } = await todosLosItems(
      comercioA.cookie,
      "comprasPorProveedor",
    );

    const visibles = kpis.comprasPorProveedor.proveedores.map(
      (fila) => fila.proveedor.id,
    );

    // Los que el panel escondio: con proveedor, y fuera de los 8 visibles.
    const escondidos = items.filter(
      (item) => item.proveedor !== null && !visibles.includes(item.proveedor.id),
    );

    expect(kpis.comprasPorProveedor.otros).toEqual({
      proveedores: escondidos.length,
      compras: sumar(escondidos, "compras"),
      unidades: sumar(escondidos, "unidades"),
    });

    // Y son los dos ultimos del ranking del fixture.
    expect(escondidos).toHaveLength(2);
    expect(escondidos.map((item) => item.unidades)).toEqual([20, 10]);
  });

  test("las compras sin proveedor vienen como una fila con proveedor nulo", async () => {
    limpiarCacheDeKpis();

    const { items, cuerpo } = await todosLosItems(
      comercioA.cookie,
      "comprasPorProveedor",
    );

    const sinProveedor = items.filter((item) => item.proveedor === null);

    expect(sinProveedor).toHaveLength(1);
    expect(sinProveedor[0].compras).toBe(cuerpo.total.sinProveedor.compras);
    expect(sinProveedor[0].unidades).toBe(cuerpo.total.sinProveedor.unidades);

    // La identidad del contrato: las filas son los proveedores con compras mas
    // el grupo sin proveedor.
    expect(cuerpo.paginacion.total).toBe(
      cuerpo.total.proveedoresConCompras + 1,
    );
  });
});

/* =========================================================================
 * 3. Los filtros de stock, y su reconciliacion con el panel
 * ======================================================================= */

describe("detalle de stock: cubos de estado", () => {
  test.each([
    ["sinStock", 1],
    ["bajoUmbral", 1],
    ["normal", 8],
  ])(
    "estado=%s: paginacion.total es el contador del panel",
    async (estado, esperado) => {
      limpiarCacheDeKpis();

      const { body: kpis } = await panel(comercioA.cookie);
      const respuesta = await detalle(comercioA.cookie, "stock", { estado });

      expect(respuesta.status).toBe(200);
      expect(respuesta.body.paginacion.total).toBe(kpis.stock[estado]);
      expect(respuesta.body.paginacion.total).toBe(esperado);
      // Todas las filas del cubo pedido, y de ningun otro.
      expect(
        respuesta.body.items.every((item) => item.estado === estado),
      ).toBe(true);
    },
  );

  test("los tres cubos son excluyentes y suman productos", async () => {
    limpiarCacheDeKpis();

    const porCubo = await Promise.all(
      ["sinStock", "bajoUmbral", "normal"].map((estado) =>
        detalle(comercioA.cookie, "stock", { estado, limite: 200 }),
      ),
    );

    const ids = porCubo.flatMap((r) => r.body.items.map((i) => i.producto.id));

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(porCubo[0].body.total.productos);
  });

  test("sinVentas=true reconcilia contra productosSinVentas del panel", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "stock", {
      sinVentas: "true",
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.paginacion.total).toBe(
      kpis.stock.productosSinVentas,
    );
    expect(respuesta.body.items.map((item) => item.producto.id)).toEqual([
      a.p7.id,
    ]);
  });

  test("el detalle de stock NO se mueve con el periodo, pero sinVentas si", async () => {
    limpiarCacheDeKpis();

    const [corto, largo] = await Promise.all([
      detalle(comercioA.cookie, "stock", { dias: 7, limite: 200 }),
      detalle(comercioA.cookie, "stock", { dias: 90, limite: 200 }),
    ]);

    expect(corto.body.alcance).toBe(ALCANCE_STOCK_ACTUAL);
    // Mismas filas y mismos saldos: el bloque es el estado de ahora.
    expect(corto.body.items).toEqual(largo.body.items);
    expect(corto.body.total.unidades).toBe(largo.body.total.unidades);

    // `sinVentas` es el unico eje que sigue al periodo, y se mueve por el
    // recorte de `created_at`: p7 se dio de alta hace 70 dias, asi que con una
    // ventana de 7 dias ya existia al empezar y cuenta, pero con una de 90 la
    // ventana arranca ANTES de que existiera y queda afuera (el panel no
    // cuenta como "no vendio" a un producto que no tuvo toda la ventana para
    // venderse).
    const [sinVentasCorto, sinVentasLargo] = await Promise.all([
      detalle(comercioA.cookie, "stock", { dias: 7, sinVentas: "true" }),
      detalle(comercioA.cookie, "stock", { dias: 90, sinVentas: "true" }),
    ]);

    expect(sinVentasCorto.body.paginacion.total).toBeGreaterThan(
      sinVentasLargo.body.paginacion.total,
    );
  });
});

describe("detalle de stock: eje de ubicacion", () => {
  test("ubicacionId reconcilia contra porUbicacion del panel", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioA.cookie);
    const deposito = kpis.stock.porUbicacion.find(
      (fila) => fila.id === a.depositoId,
    );

    const respuesta = await detalle(comercioA.cookie, "stock", {
      ubicacionId: a.depositoId,
      limite: 200,
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.total.ubicacion).toEqual({
      id: deposito.id,
      nombre: deposito.nombre,
      unidades: deposito.unidades,
      productos: deposito.productos,
    });

    // La asimetria del panel, espejada: `unidades` suma TODAS las filas de la
    // ubicacion y `productos` cuenta solo las de saldo positivo. Si el detalle
    // unificara el criterio, uno de los dos numeros dejaria de cerrar.
    const items = respuesta.body.items;
    expect(sumar(items, "cantidad")).toBe(deposito.unidades);
    expect(items.filter((item) => item.cantidad > 0)).toHaveLength(
      deposito.productos,
    );

    // En el Deposito estan p10 (40) y p9 (557), por cantidad ascendente.
    expect(items.map((item) => item.producto.id)).toEqual([a.p10.id, a.p9.id]);
    expect(items.map((item) => item.cantidad)).toEqual([40, 557]);
  });

  /**
   * El cubo sale del saldo del PRODUCTO, no del de la ubicacion.
   *
   * p10 tiene 100 unidades en total (60 en Principal, 40 en Deposito) y un
   * umbral de 50: es `normal`, y asi lo cuenta el panel. Filtrando el Deposito
   * se ven sus 40 unidades, pero el cubo sigue siendo `normal`, porque el
   * umbral es del producto y no del estante. Si el estado se calculara sobre el
   * saldo local, aca diria `bajoUmbral` y el detalle contradiria al panel.
   */
  test("el cubo de estado no se calcula sobre el saldo de la ubicacion", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "stock", {
      ubicacionId: a.depositoId,
      limite: 200,
    });

    const fila = respuesta.body.items.find(
      (item) => item.producto.id === a.p10.id,
    );

    expect(fila.cantidad).toBe(40);
    expect(fila.umbral).toBe(50);
    expect(fila.estado).toBe("normal");

    // Y el mismo producto, sin filtro de ubicacion, con su saldo global.
    const global = await detalle(comercioA.cookie, "stock", { limite: 200 });
    const mismo = global.body.items.find(
      (item) => item.producto.id === a.p10.id,
    );

    expect(mismo.cantidad).toBe(100);
    expect(mismo.estado).toBe("normal");
  });

  test("Principal y Deposito no se mezclan", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "stock", {
      ubicacionId: a.principalId,
      limite: 200,
    });

    const ids = respuesta.body.items.map((item) => item.producto.id);

    expect(ids).toContain(a.p1.id);
    // p9 nacio en Principal con stock 0, asi que tiene fila ahi; lo que no
    // puede es traer las unidades del Deposito.
    const p9 = respuesta.body.items.find((item) => item.producto.id === a.p9.id);
    expect(p9.cantidad).toBe(0);

    // p10 esta en las dos, con 60 aca y 40 alla.
    const p10 = respuesta.body.items.find(
      (item) => item.producto.id === a.p10.id,
    );
    expect(p10.cantidad).toBe(60);
  });

  test("una ubicacion de otro comercio no devuelve filas", async () => {
    limpiarCacheDeKpis();

    const { body: kpisDeB } = await panel(comercioB.cookie);
    const deB = kpisDeB.stock.porUbicacion[0].id;

    const respuesta = await detalle(comercioA.cookie, "stock", {
      ubicacionId: deB,
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.items).toEqual([]);
    expect(respuesta.body.paginacion.total).toBe(0);
    // Ni el nombre de la ubicacion ajena: no se confirma que exista.
    expect(respuesta.body.total.ubicacion).toBeNull();
  });
});

/* =========================================================================
 * 4. Periodo sin datos
 * ======================================================================= */

describe("un KPI sin datos en el periodo", () => {
  test.each([
    ["rotacion", { ventas: 0, unidadesVendidas: 0, productos: 0 }],
    [
      "comprasPorProveedor",
      { compras: 0, unidades: 0, proveedoresConCompras: 0 },
    ],
  ])("%s: ceros y no nulls, y la paginacion en 0", async (indicador, ceros) => {
    limpiarCacheDeKpis();

    // Un rango entero en el pasado, antes de que existiera el comercio.
    const respuesta = await detalle(comercioA.cookie, indicador, {
      desde: haceDias(300).toISOString(),
      hasta: haceDias(200).toISOString(),
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.items).toEqual([]);
    expect(respuesta.body.paginacion.total).toBe(0);
    expect(respuesta.body.paginacion.totalPaginas).toBe(0);

    for (const [campo, valor] of Object.entries(ceros)) {
      expect(respuesta.body.total[campo]).toBe(valor);
    }

    expect(respuesta.body.total.montos).toBeNull();
  });

  test("comprasPorProveedor sin compras deja sinProveedor en null", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor", {
      desde: haceDias(300).toISOString(),
      hasta: haceDias(200).toISOString(),
    });

    expect(respuesta.body.total.sinProveedor).toBeNull();
  });
});

/* =========================================================================
 * 5. Validacion y errores
 * ======================================================================= */

describe("validacion", () => {
  test("un indicador inexistente es 400 con los tres nombres", async () => {
    const respuesta = await detalle(comercioA.cookie, "ventas");

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.error).toBe(
      'El indicador no existe: los indicadores son "stock", "rotacion", "comprasPorProveedor"',
    );
  });

  test("un indicador mal escrito tambien es 400, no 404", async () => {
    // Con tilde y con mayuscula: los dos errores de tipeo mas probables.
    for (const mal of ["rotación", "Rotacion", "compras-por-proveedor"]) {
      const respuesta = await detalle(comercioA.cookie, mal);
      expect(respuesta.status).toBe(400);
    }
  });

  test("los tres indicadores del contrato responden 200", async () => {
    limpiarCacheDeKpis();

    for (const indicador of INDICADORES) {
      const respuesta = await detalle(comercioA.cookie, indicador);
      expect(respuesta.status).toBe(200);
      expect(respuesta.body.indicador).toBe(indicador);
    }
  });

  test("el alcance dice si el indicador sigue al periodo", async () => {
    limpiarCacheDeKpis();

    const [stock, rotacion, compras] = await Promise.all(
      INDICADORES.map((indicador) => detalle(comercioA.cookie, indicador)),
    );

    expect(stock.body.alcance).toBe(ALCANCE_STOCK_ACTUAL);
    expect(rotacion.body.alcance).toBe(ALCANCE_PERIODO);
    expect(compras.body.alcance).toBe(ALCANCE_PERIODO);
  });

  test("los filtros de stock en otro indicador son 400", async () => {
    for (const [nombre, valor] of [
      ["estado", "sinStock"],
      ["sinVentas", "true"],
      ["ubicacionId", a.principalId],
    ]) {
      const respuesta = await detalle(comercioA.cookie, "rotacion", {
        [nombre]: valor,
      });

      expect(respuesta.status).toBe(400);
      expect(respuesta.body.error).toBe(
        `El parámetro "${nombre}" solo aplica al detalle de "stock"`,
      );
    }
  });

  test("un estado que no es un cubo es 400", async () => {
    const respuesta = await detalle(comercioA.cookie, "stock", {
      estado: "sinVentas",
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.error).toMatch(/los estados son/);
  });

  test("un ubicacionId que no es UUID es 400 y no un 500 por el 22P02", async () => {
    const respuesta = await detalle(comercioA.cookie, "stock", {
      ubicacionId: "no-es-un-uuid",
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.error).toBe(
      'El parámetro "ubicacionId" no es válido',
    );
  });

  /**
   * El periodo se valida con `validarParametrosKpis` + `ventanaDeKpis` (HU-23),
   * no con una copia: por eso lo que se afirma es que el mensaje es EL MISMO
   * que devuelve el panel. Si alguien escribiera una segunda validacion de
   * fechas aca, estos tests se caen aunque los codigos coincidan.
   */
  describe("el periodo se valida igual que en el panel", () => {
    test.each([
      ["dias y rango juntos", { dias: 5, desde: "2026-03-01T00:00:00.000Z", hasta: "2026-03-31T00:00:00.000Z" }],
      ["un solo extremo", { desde: "2026-03-01T00:00:00.000Z" }],
      ["el otro extremo solo", { hasta: "2026-03-31T00:00:00.000Z" }],
      ["una fecha sin zona", { desde: "2026-03-01T00:00:00", hasta: "2026-03-31T00:00:00" }],
      ["fechas invertidas", { desde: "2026-03-31T00:00:00.000Z", hasta: "2026-03-01T00:00:00.000Z" }],
      ["un rango de mas de 366 dias", { desde: "2024-01-01T00:00:00.000Z", hasta: "2026-01-01T00:00:00.000Z" }],
      ["dias no entero", { dias: "abc" }],
      ["dias en cero", { dias: 0 }],
    ])("%s: mismo codigo y mismo mensaje que el panel", async (_caso, query) => {
      const [delPanel, delDetalle] = await Promise.all([
        panel(comercioA.cookie, query),
        detalle(comercioA.cookie, "rotacion", query),
      ]);

      expect(delPanel.status).toBe(400);
      expect(delDetalle.status).toBe(delPanel.status);
      expect(delDetalle.body.error).toBe(delPanel.body.error);
    });

    test("el tope de dias se recorta en silencio, igual que el panel", async () => {
      limpiarCacheDeKpis();

      const respuesta = await detalle(comercioA.cookie, "rotacion", {
        dias: 500,
      });

      expect(respuesta.status).toBe(200);
      expect(respuesta.body.periodo.dias).toBe(DIAS_MAXIMOS);
    });

    test("la zona horaria del periodo viaja al cliente", async () => {
      limpiarCacheDeKpis();

      const { body: kpis } = await panel(comercioA.cookie);
      const respuesta = await detalle(comercioA.cookie, "rotacion");

      expect(respuesta.body.periodo.zonaHoraria).toBe(
        kpis.periodo.zonaHoraria,
      );
      expect(respuesta.body.periodo.dias).toBe(kpis.periodo.dias);
    });
  });
});

/* =========================================================================
 * 6. Paginacion
 * ======================================================================= */

describe("paginacion", () => {
  test("la forma del objeto es la de HU-21", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor", {
      limite: 4,
      pagina: 2,
    });

    expect(respuesta.body.paginacion).toEqual({
      pagina: 2,
      limite: 4,
      total: 11,
      totalPaginas: 3,
    });
    expect(respuesta.body.items).toHaveLength(4);
  });

  test("los defaults son los de HU-21", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor");

    expect(respuesta.body.paginacion.pagina).toBe(1);
    expect(respuesta.body.paginacion.limite).toBe(50);
  });

  test("el limite en el tope pasa", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "rotacion", {
      limite: LIMITE_HISTORIAL_MAXIMO,
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.paginacion.limite).toBe(LIMITE_HISTORIAL_MAXIMO);
  });

  test("pasado del tope se recorta en silencio, no es 400", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "rotacion", {
      limite: LIMITE_HISTORIAL_MAXIMO + 1,
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.paginacion.limite).toBe(LIMITE_HISTORIAL_MAXIMO);
  });

  test.each([
    ["cero", 0],
    ["negativo", -1],
    ["no numerico", "abc"],
    ["notacion cientifica", "1e3"],
  ])("un limite %s es 400", async (_caso, limite) => {
    const respuesta = await detalle(comercioA.cookie, "rotacion", { limite });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.error).toBe(
      'El parámetro "limite" debe ser un número entero mayor a 0',
    );
  });

  test("una pagina pasada del final es 200 con items vacio", async () => {
    limpiarCacheDeKpis();

    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor", {
      pagina: 99,
    });

    expect(respuesta.status).toBe(200);
    expect(respuesta.body.items).toEqual([]);
    // El total sigue siendo el del periodo, no el de la pagina.
    expect(respuesta.body.paginacion.total).toBe(11);
    expect(respuesta.body.total.compras).toBe(11);
  });

  test("ninguna fila se repite ni se saltea entre paginas", async () => {
    limpiarCacheDeKpis();

    const { items } = await todosLosItems(
      comercioA.cookie,
      "comprasPorProveedor",
      {},
      2,
    );

    const claves = items.map((item) => item.proveedor?.id ?? "sin-proveedor");

    expect(new Set(claves).size).toBe(claves.length);
    expect(claves).toHaveLength(11);
  });
});

/* =========================================================================
 * 7. Aislamiento por comercio_id
 * ======================================================================= */

describe("aislamiento por comercio", () => {
  test("el detalle de A no trae nada de B", async () => {
    limpiarCacheDeKpis();

    const { items } = await todosLosItems(comercioA.cookie, "rotacion");
    const nombres = items.map((item) => item.producto.nombre);

    expect(nombres).not.toContain("Producto de B");
    // Las 111 unidades vendidas por B no pueden estar en ningun total de A.
    const compras = await detalle(comercioA.cookie, "comprasPorProveedor");
    expect(compras.body.total.unidades).toBe(557);
  });

  test("B ve sus propios numeros, distintos de los de A", async () => {
    limpiarCacheDeKpis();

    const { body: kpis } = await panel(comercioB.cookie);
    const respuesta = await detalle(comercioB.cookie, "comprasPorProveedor");

    expect(respuesta.body.total.compras).toBe(kpis.comprasPorProveedor.compras);
    expect(respuesta.body.total.unidades).toBe(333);
    expect(respuesta.body.items).toHaveLength(1);
    expect(respuesta.body.items[0].proveedor.nombre).toBe("Proveedor de B");
  });

  test("un comercioId en la query string se ignora", async () => {
    limpiarCacheDeKpis();

    const limpio = await detalle(comercioA.cookie, "comprasPorProveedor");
    const inyectado = await detalle(comercioA.cookie, "comprasPorProveedor", {
      comercioId: "00000000-0000-0000-0000-000000000000",
    });

    expect(inyectado.status).toBe(200);
    expect(inyectado.body.total).toEqual(limpio.body.total);
  });
});

/* =========================================================================
 * 8. El borde de la cache
 * ======================================================================= */

describe("el borde de la cache", () => {
  test("el panel cachea y el detalle no: igual coinciden", async () => {
    limpiarCacheDeKpis();

    const primera = await panel(comercioA.cookie);
    const segunda = await panel(comercioA.cookie);

    // El panel sale de la cache: misma foto.
    expect(segunda.body.generadoEn).toBe(primera.body.generadoEn);

    const unDetalle = await detalle(comercioA.cookie, "comprasPorProveedor");
    const otroDetalle = await detalle(comercioA.cookie, "comprasPorProveedor");

    // El detalle NO se cachea: cada pedido es su propia foto.
    expect(otroDetalle.body.generadoEn).not.toBe(unDetalle.body.generadoEn);

    // Y aun asi los numeros cierran contra el panel cacheado.
    expect(unDetalle.body.total.compras).toBe(
      segunda.body.comprasPorProveedor.compras,
    );
  });

  test("una compra nueva mueve la huella, y los dos siguen coincidiendo", async () => {
    limpiarCacheDeKpis();

    const antes = await panel(comercioA.cookie);

    await registrarMovimiento(comercioA.cookie, {
      productoId: a.p9.id,
      tipo: "compra",
      cantidad: 13,
      proveedorId: a.proveedores[0].id,
      ubicacionId: a.depositoId,
    });

    const despues = await panel(comercioA.cookie);

    // La huella cambio —toda compra hace upsert en `stock`—, asi que el panel
    // recalculo en vez de servir lo guardado.
    expect(despues.body.generadoEn).not.toBe(antes.body.generadoEn);
    expect(despues.body.comprasPorProveedor.compras).toBe(12);

    const respuesta = await detalle(comercioA.cookie, "comprasPorProveedor");

    expect(respuesta.body.total.compras).toBe(
      despues.body.comprasPorProveedor.compras,
    );
    expect(respuesta.body.total.unidades).toBe(
      despues.body.comprasPorProveedor.unidades,
    );
  });

  /**
   * Lo que NO se puede afirmar, y queda escrito en vez de testeado.
   *
   * La huella de la cache no mira `movimiento`: se apoya en que todo
   * movimiento pase por `aplicarMovimiento`, que hace upsert en `stock`. Un
   * `UPDATE` directo de `movimiento.fecha` —que es lo que hacen los fixtures
   * para tener movimientos en el pasado, porque el POST no acepta fecha— NO
   * mueve la huella, asi que el panel puede seguir sirviendo numeros de antes
   * del cambio mientras el detalle, que no cachea, ya ve los de despues.
   *
   * No se testea como comportamiento esperado porque NINGUN camino de
   * produccion puede producirlo: el libro es append-only y no hay endpoint que
   * edite una fila. Es un artefacto del fixture, y por eso este archivo llama
   * a `limpiarCacheDeKpis()` despues de correr fechas y antes de cada
   * comparacion entre los dos endpoints.
   */
  test("documentado: correr fechas a mano no invalida la cache", async () => {
    limpiarCacheDeKpis();

    const antes = await panel(comercioA.cookie);

    // Una venta movida fuera de la ventana por detras de la app.
    await db
      .update(movimiento)
      .set({ fecha: haceDias(80) })
      .where(eq(movimiento.id, a.ventaParaMover));

    const despues = await panel(comercioA.cookie);

    // Misma foto: la huella no se movio. Esto NO es deseable, es la constancia
    // de por que los tests limpian la cache a mano.
    expect(despues.body.generadoEn).toBe(antes.body.generadoEn);

    limpiarCacheDeKpis();

    const recalculado = await panel(comercioA.cookie);
    const respuesta = await detalle(comercioA.cookie, "rotacion");

    // Con la cache limpia, los dos vuelven a coincidir.
    expect(respuesta.body.total.ventas).toBe(
      recalculado.body.rotacion.ventas,
    );
  });
});
