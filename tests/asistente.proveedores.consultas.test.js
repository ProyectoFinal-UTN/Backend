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
  comprasAProveedor,
  datosDeProveedor,
  indicadoresDelNegocio,
  proveedoresDeProducto,
} from "../src/services/asistente.consultas.service.js";
import { limpiarCacheDeKpis } from "../src/services/kpis.service.js";

/**
 * Integracion de las consultas que HU-33 le suma al asistente: proveedores de
 * un producto, datos de un proveedor, compras a un proveedor e indicadores.
 *
 * Contra la base real y sin mockear, por lo mismo que
 * tests/asistente.consultas.test.js: lo que se prueba vive en el SQL —la
 * busqueda por nombre, los proveedores dados de baja, la ventana de compras, el
 * agrupado por producto y, sobre todo, el filtro por comercio—. Ninguna llama
 * al LLM.
 */

const SUFIJO = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const correo = (etiqueta) => `test-hu33-${etiqueta}-${SUFIJO}@test.local`;
const PASSWORD = "unaClaveSegura123";

/** Ver tests/asistente.consultas.test.js: el fixture hace decenas de viajes. */
const TIMEOUT_FIXTURE = 120000;

let contadorCodigo = 0;
function codigoBarras() {
  contadorCodigo += 1;
  return `77901${Date.now().toString().slice(-6)}${contadorCodigo}`.slice(0, 13);
}

function hace(dias) {
  return new Date(Date.now() - dias * 24 * 60 * 60 * 1000);
}

async function registrarComercio(etiqueta) {
  const email = correo(etiqueta);

  const respuesta = await request(app)
    .post("/api/auth/sign-up/email")
    .send({ name: `Comercio ${etiqueta}`, email, password: PASSWORD });

  expect(respuesta.status).toBe(200);

  const cookie = (respuesta.headers["set-cookie"] ?? [])
    .map((c) => c.split(";")[0])
    .join("; ");

  const [fila] = await db
    .select({ id: comercio.id })
    .from(comercio)
    .innerJoin(member, eq(member.organizationId, comercio.organizationId))
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(user.email, email));

  return { email, cookie, comercioId: fila.id };
}

async function crearProducto(cookie, nombre, { stockActual = 10, antiguedadEnDias } = {}) {
  const respuesta = await request(app)
    .post("/api/productos")
    .set("Cookie", cookie)
    .send({
      nombre,
      codigoBarras: codigoBarras(),
      categoria: "Almacén",
      unidadMedida: "unidad",
      umbralMinimo: 2,
      stockActual,
    });

  expect(respuesta.status).toBe(201);

  if (antiguedadEnDias) {
    await db
      .update(producto)
      .set({ createdAt: hace(antiguedadEnDias) })
      .where(eq(producto.id, respuesta.body.id));
  }

  return respuesta.body;
}

async function crearProveedor(cookie, datos) {
  const respuesta = await request(app)
    .post("/api/proveedores")
    .set("Cookie", cookie)
    .send(datos);

  expect(respuesta.status).toBe(201);
  return respuesta.body;
}

async function asociar(cookie, productoId, proveedorId) {
  const respuesta = await request(app)
    .post(`/api/productos/${productoId}/proveedores`)
    .set("Cookie", cookie)
    .send({ proveedorId });

  expect([200, 201]).toContain(respuesta.status);
}

async function registrar(cookie, datos, antiguedadEnDias) {
  const respuesta = await request(app)
    .post("/api/movimientos")
    .set("Cookie", cookie)
    .send(datos);

  expect(respuesta.status).toBe(201);

  if (antiguedadEnDias) {
    await db
      .update(movimiento)
      .set({ fecha: hace(antiguedadEnDias) })
      .where(eq(movimiento.id, respuesta.body.movimiento.id));
  }
}

let principal;
let vecino;
const ids = {};

beforeAll(async () => {
  principal = await registrarComercio("principal");
  vecino = await registrarComercio("vecino");

  const { cookie } = principal;

  const sur = await crearProveedor(cookie, {
    nombre: "Distribuidora Sur",
    contacto: "Juan Pérez",
    telefono: "11 4444-5555",
    correo: "ventas@sur.test",
    rubro: "Almacén",
    condicionesPago: "30 días",
  });
  const norte = await crearProveedor(cookie, {
    nombre: "Bebidas Norte",
    rubro: "Bebidas",
  });
  const deBaja = await crearProveedor(cookie, { nombre: "Mayorista Viejo" });
  ids.sur = sur.id;
  ids.norte = norte.id;
  ids.deBaja = deBaja.id;

  const yerba = await crearProducto(cookie, "Yerba Playadito", {
    stockActual: 20,
    antiguedadEnDias: 60,
  });
  const azucar = await crearProducto(cookie, "Azúcar Ledesma", {
    stockActual: 10,
    antiguedadEnDias: 60,
  });
  // Con stock, viejo y sin ventas: es "lo que no se vende".
  const fernet = await crearProducto(cookie, "Fernet Branca", {
    stockActual: 6,
    antiguedadEnDias: 60,
  });
  // Sin proveedores asociados.
  const alfajor = await crearProducto(cookie, "Alfajor Jorgito", { stockActual: 5 });
  ids.alfajor = alfajor.id;

  await asociar(cookie, yerba.id, sur.id);
  await asociar(cookie, azucar.id, sur.id);
  await asociar(cookie, fernet.id, norte.id);
  // Asociado a uno dado de baja: no tiene que nombrarse como proveedor.
  await asociar(cookie, yerba.id, deBaja.id);

  // Compras a Sur: dos de yerba y una de azucar adentro de la ventana, y una
  // de yerba vieja que queda afuera de una ventana de 30 dias.
  await registrar(cookie, { productoId: yerba.id, tipo: "compra", cantidad: 12, proveedorId: sur.id });
  await registrar(cookie, { productoId: yerba.id, tipo: "compra", cantidad: 8, proveedorId: sur.id }, 5);
  await registrar(cookie, { productoId: azucar.id, tipo: "compra", cantidad: 6, proveedorId: sur.id }, 10);
  await registrar(cookie, { productoId: yerba.id, tipo: "compra", cantidad: 100, proveedorId: sur.id }, 60);

  // Una compra al proveedor que despues se da de baja: se le compro igual.
  await registrar(cookie, { productoId: yerba.id, tipo: "compra", cantidad: 3, proveedorId: deBaja.id }, 2);
  const baja = await request(app)
    .delete(`/api/proveedores/${deBaja.id}`)
    .set("Cookie", cookie);
  if (![200, 204].includes(baja.status)) {
    throw new Error(`No se pudo dar de baja el proveedor: ${baja.status}`);
  }

  // Ventas: la yerba es lo mas vendido.
  await registrar(cookie, { productoId: yerba.id, tipo: "venta", cantidad: 4 });
  await registrar(cookie, { productoId: yerba.id, tipo: "venta", cantidad: 3 }, 3);
  await registrar(cookie, { productoId: azucar.id, tipo: "venta", cantidad: 1 }, 1);

  // El vecino tiene un proveedor con el mismo nombre y le compro: si el filtro
  // por comercio faltara, saldria en las respuestas del principal.
  const surVecino = await crearProveedor(vecino.cookie, {
    nombre: "Distribuidora Sur",
    telefono: "0800-VECINO",
  });
  const yerbaVecino = await crearProducto(vecino.cookie, "Yerba Playadito");
  await asociar(vecino.cookie, yerbaVecino.id, surVecino.id);
  await registrar(vecino.cookie, {
    productoId: yerbaVecino.id,
    tipo: "compra",
    cantidad: 500,
    proveedorId: surVecino.id,
  });

  limpiarCacheDeKpis();
}, TIMEOUT_FIXTURE);

afterAll(async () => {
  const patron = `%-${SUFIJO}@test.local`;

  const creadas = await db
    .select({ organizationId: member.organizationId })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(like(user.email, patron));

  const organizaciones = creadas.map((fila) => fila.organizationId);

  // El comercio primero: `movimiento.usuario_id` es `onDelete: restrict`.
  if (organizaciones.length > 0) {
    await db.delete(comercio).where(inArray(comercio.organizationId, organizaciones));
  }

  await db.delete(user).where(like(user.email, patron));

  if (organizaciones.length > 0) {
    await db.delete(organization).where(inArray(organization.id, organizaciones));
  }

  await cerrarConexion();
});

describe("datosDeProveedor", () => {
  test("encuentra por nombre parcial, con contacto y productos", async () => {
    const resultado = await datosDeProveedor(principal.comercioId, { busqueda: "sur" });

    expect(resultado).toEqual([
      {
        nombre: "Distribuidora Sur",
        contacto: "Juan Pérez",
        telefono: "11 4444-5555",
        correo: "ventas@sur.test",
        rubro: "Almacén",
        condicionesPago: "30 días",
        totalProductos: 2,
        productos: ["Azúcar Ledesma", "Yerba Playadito"],
      },
    ]);
  });

  test("encuentra por rubro y por persona de contacto", async () => {
    const porRubro = await datosDeProveedor(principal.comercioId, { busqueda: "bebidas" });
    const porContacto = await datosDeProveedor(principal.comercioId, { busqueda: "juan" });

    expect(porRubro.map((p) => p.nombre)).toEqual(["Bebidas Norte"]);
    expect(porContacto.map((p) => p.nombre)).toEqual(["Distribuidora Sur"]);
  });

  test("sin búsqueda lista los activos del comercio, sin los dados de baja", async () => {
    const resultado = await datosDeProveedor(principal.comercioId, {});

    expect(resultado.map((p) => p.nombre)).toEqual(["Bebidas Norte", "Distribuidora Sur"]);
  });

  test("no ve los proveedores de otro comercio", async () => {
    const resultado = await datosDeProveedor(principal.comercioId, { busqueda: "sur" });

    expect(resultado.map((p) => p.telefono)).not.toContain("0800-VECINO");
  });
});

describe("proveedoresDeProducto", () => {
  test("a quién se le compra un producto, sin los proveedores dados de baja", async () => {
    const resultado = await proveedoresDeProducto(principal.comercioId, { busqueda: "yerba" });

    expect(resultado).toHaveLength(1);
    expect(resultado[0].nombre).toBe("Yerba Playadito");
    expect(resultado[0].proveedores.map((p) => p.nombre)).toEqual(["Distribuidora Sur"]);
    expect(resultado[0].proveedores[0].telefono).toBe("11 4444-5555");
  });

  test("un producto sin proveedores viaja con la lista vacía", async () => {
    const resultado = await proveedoresDeProducto(principal.comercioId, { busqueda: "alfajor" });

    expect(resultado).toEqual([
      expect.objectContaining({ nombre: "Alfajor Jorgito", proveedores: [] }),
    ]);
  });

  test("sin búsqueda no trae el catálogo entero", async () => {
    expect(await proveedoresDeProducto(principal.comercioId, { busqueda: "  " })).toEqual([]);
  });
});

describe("comprasAProveedor", () => {
  test("agrupa por producto las compras de la ventana", async () => {
    const resultado = await comprasAProveedor(principal.comercioId, {
      busqueda: "distribuidora sur",
      dias: 30,
    });

    expect(resultado.dias).toBe(30);
    expect(resultado.proveedores).toHaveLength(1);

    const [sur] = resultado.proveedores;
    // La compra de hace 60 dias queda afuera, y la del vecino tambien.
    expect(sur).toMatchObject({ nombre: "Distribuidora Sur", compras: 3, unidades: 26 });
    expect(sur.productos).toEqual([
      { producto: "Yerba Playadito", unidadMedida: "unidad", compras: 2, unidades: 20 },
      { producto: "Azúcar Ledesma", unidadMedida: "unidad", compras: 1, unidades: 6 },
    ]);
    expect(sur.ultimaCompra).toBeInstanceOf(Date);
  });

  test("con una ventana más chica cuenta menos", async () => {
    const resultado = await comprasAProveedor(principal.comercioId, {
      busqueda: "sur",
      dias: 7,
    });

    expect(resultado.proveedores[0]).toMatchObject({ compras: 2, unidades: 20 });
  });

  test("incluye a los proveedores dados de baja: se les compró igual", async () => {
    const resultado = await comprasAProveedor(principal.comercioId, {
      busqueda: "mayorista",
    });

    expect(resultado.proveedores).toEqual([
      expect.objectContaining({ nombre: "Mayorista Viejo", compras: 1, unidades: 3 }),
    ]);
  });

  test("un proveedor al que no se le compró devuelve cero, no lo omite", async () => {
    const resultado = await comprasAProveedor(principal.comercioId, { busqueda: "norte" });

    expect(resultado.proveedores).toEqual([
      { nombre: "Bebidas Norte", compras: 0, unidades: 0, ultimaCompra: null, productos: [] },
    ]);
  });
});

describe("indicadoresDelNegocio", () => {
  test("resume los KPIs: más vendido, sin ventas y compras por proveedor", async () => {
    const resultado = await indicadoresDelNegocio(principal.comercioId, { dias: 30 });

    expect(resultado.dias).toBe(30);
    expect(resultado.ventas).toEqual({ ventas: 3, unidadesVendidas: 8 });
    expect(resultado.masVendidos[0]).toMatchObject({
      producto: "Yerba Playadito",
      ventas: 2,
      unidadesVendidas: 7,
    });

    // El Fernet tiene stock, existe hace 60 dias y no se vendio. El Alfajor
    // tampoco se vendio, pero es nuevo: no tiene poca rotacion.
    expect(resultado.conStockYSinVentas.productos.map((p) => p.producto)).toEqual([
      "Fernet Branca",
    ]);

    expect(resultado.comprasPorProveedor.proveedores).toEqual(
      expect.arrayContaining([
        { proveedor: "Distribuidora Sur", compras: 3, unidades: 26 },
        { proveedor: "Mayorista Viejo", compras: 1, unidades: 3 },
      ]),
    );
  });

  test("no mezcla los números del vecino", async () => {
    const resultado = await indicadoresDelNegocio(principal.comercioId, { dias: 30 });

    expect(resultado.comprasPorProveedor.unidades).toBeLessThan(500);
  });
});
