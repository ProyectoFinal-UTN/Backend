import { afterAll, beforeAll, describe, expect, test } from "@jest/globals";
import request from "supertest";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { app } from "../src/app.js";
import { cerrarConexion, db } from "../src/db/client.js";
import {
  alerta,
  comercio,
  member,
  movimiento,
  organization,
  stock,
  user,
} from "../src/db/schema.js";
import { RENGLONES_MAXIMOS } from "../src/services/movimientosOperacion.service.js";

/**
 * Test de integracion de HU-34 (venta o compra de varios productos en una sola
 * operacion, SCRUM-165/167).
 *
 * Corre contra la base real, como tests/movimientos.test.js: lo que se prueba
 * es el todo o nada de la transaccion, el invariante STOCK = SUM(MOVIMIENTO),
 * el filtrado por `comercio_id`, el orden de los candados bajo concurrencia y
 * las alertas, y nada de eso tiene sentido sin datos de verdad. La validacion
 * pura esta en tests/movimientosOperacion.service.test.js y el push en
 * tests/push.test.js.
 */

const SUFIJO = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const correo = (etiqueta) => `test-hu34-${etiqueta}-${SUFIJO}@test.local`;
const PASSWORD = "unaClaveSegura123";
const TIMEOUT_FIXTURE = 120000;
const TIMEOUT_CONCURRENCIA = 90000;
const ID_INEXISTENTE = "123e4567-e89b-12d3-a456-426614174000";

let contadorCodigo = 0;
function codigoBarras() {
  contadorCodigo += 1;
  return `77934${Date.now().toString().slice(-6)}${contadorCodigo}`.slice(0, 13);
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
    .select({ usuarioId: user.id, comercioId: comercio.id })
    .from(user)
    .innerJoin(member, eq(member.userId, user.id))
    .innerJoin(comercio, eq(comercio.organizationId, member.organizationId))
    .where(eq(user.email, email));

  return { email, cookie, ...fila };
}

let contadorProducto = 0;
async function crearProducto(
  cookie,
  { stockActual = 20, umbralMinimo = 0, ubicacionId } = {},
) {
  contadorProducto += 1;
  const respuesta = await request(app)
    .post("/api/productos")
    .set("Cookie", cookie)
    .send({
      nombre: `Producto HU-34 ${contadorProducto}`,
      codigoBarras: codigoBarras(),
      categoria: "Almacén",
      unidadMedida: "unidad",
      umbralMinimo,
      stockActual,
      ubicacionId,
    });

  expect(respuesta.status).toBe(201);
  return respuesta.body;
}

async function crearUbicacion(cookie, nombre) {
  const respuesta = await request(app)
    .post("/api/ubicaciones")
    .set("Cookie", cookie)
    .send({ nombre });

  expect(respuesta.status).toBe(201);
  return respuesta.body.id;
}

async function crearProveedor(cookie) {
  const respuesta = await request(app)
    .post("/api/proveedores")
    .set("Cookie", cookie)
    .send({ nombre: `Proveedor ${codigoBarras()}` });

  expect(respuesta.status).toBe(201);
  return respuesta.body.id;
}

const operar = (cookie, body) =>
  request(app).post("/api/movimientos/operaciones").set("Cookie", cookie).send(body);

const moverSuelto = (cookie, body) =>
  request(app).post("/api/movimientos").set("Cookie", cookie).send(body);

const transferir = (cookie, body) =>
  request(app).post("/api/transferencias").set("Cookie", cookie).send(body);

/** Saldo cacheado de (producto, ubicacion), o null si la fila no existe. */
async function leerStock(productoId, ubicacionId) {
  const [fila] = await db
    .select({ cantidad: stock.cantidad })
    .from(stock)
    .where(and(eq(stock.productoId, productoId), eq(stock.ubicacionId, ubicacionId)));

  return fila ? fila.cantidad : null;
}

async function contarMovimientos(productoIds) {
  const [fila] = await db
    .select({ c: sql`count(*)::int` })
    .from(movimiento)
    .where(inArray(movimiento.productoId, productoIds));

  return fila.c;
}

/**
 * Cada fila de stock de estos productos contra la suma de su libro. Devuelve
 * las que no coinciden (tiene que ser una lista vacia) y las que quedaron en
 * negativo.
 */
async function revisarInvariante(productoIds) {
  // Dos consultas y la comparacion en JS, y no una subconsulta correlacionada
  // con `sql`: en un template Drizzle emite las columnas sin calificar y
  // adentro del subselect resuelven contra `movimiento`, no contra `stock`
  // (ver el comentario de `leerSituacion` en alertas.service.js).
  const [cache, sumas] = await Promise.all([
    db
      .select({
        productoId: stock.productoId,
        ubicacionId: stock.ubicacionId,
        cantidad: stock.cantidad,
      })
      .from(stock)
      .where(inArray(stock.productoId, productoIds)),
    db
      .select({
        productoId: movimiento.productoId,
        ubicacionId: movimiento.ubicacionId,
        total: sql`sum(${movimiento.cantidad})::int`.mapWith(Number),
      })
      .from(movimiento)
      .where(inArray(movimiento.productoId, productoIds))
      .groupBy(movimiento.productoId, movimiento.ubicacionId),
  ]);

  const libroDe = (fila) =>
    sumas.find(
      (s) => s.productoId === fila.productoId && s.ubicacionId === fila.ubicacionId,
    )?.total ?? 0;

  const filas = cache.map((fila) => ({
    productoId: fila.productoId,
    ubicacionId: fila.ubicacionId,
    cache: fila.cantidad,
    libro: libroDe(fila),
  }));

  return {
    descuadradas: filas.filter((f) => f.cache !== f.libro),
    negativas: filas.filter((f) => f.cache < 0),
    filas: filas.length,
  };
}

const alertasDe = (productoId) =>
  db.select().from(alerta).where(eq(alerta.productoId, productoId));

async function activasDe(productoId) {
  return (await alertasDe(productoId)).filter((a) => a.estado === "activa");
}

const renglon = (producto, cantidad, ubicacionId) => ({
  productoId: producto.id,
  cantidad,
  ubicacionId,
});

let tienda;
let unaSola;
let otra;
let salon;
let deposito;
let proveedor;
let proveedorAjeno;
let productoAjeno;
let ubicacionAjena;

beforeAll(async () => {
  tienda = await registrarComercio("tienda");
  unaSola = await registrarComercio("una-sola");
  otra = await registrarComercio("otra");

  // La primera ubicacion sale del alta de cualquier producto.
  const semilla = await crearProducto(tienda.cookie, { stockActual: 1 });
  salon = semilla.stock.ubicacionId;
  deposito = await crearUbicacion(tienda.cookie, "Depósito");
  proveedor = await crearProveedor(tienda.cookie);

  productoAjeno = await crearProducto(otra.cookie, { stockActual: 50 });
  ubicacionAjena = productoAjeno.stock.ubicacionId;
  proveedorAjeno = await crearProveedor(otra.cookie);
}, TIMEOUT_FIXTURE);

afterAll(async () => {
  const patron = `%-${SUFIJO}@test.local`;

  const creadas = await db
    .select({ organizationId: member.organizationId })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(like(user.email, patron));

  const ids = creadas.map((fila) => fila.organizationId);

  // El comercio antes que el usuario: `movimiento.usuario_id` es `restrict`.
  if (ids.length > 0) {
    await db.delete(comercio).where(inArray(comercio.organizationId, ids));
  }

  await db.delete(user).where(like(user.email, patron));

  if (ids.length > 0) {
    await db.delete(organization).where(inArray(organization.id, ids));
  }

  await cerrarConexion();
}, TIMEOUT_FIXTURE);

describe("Sin sesión", () => {
  test("responde 401 y no registra nada", async () => {
    const respuesta = await request(app)
      .post("/api/movimientos/operaciones")
      .send({
        tipo: "venta",
        renglones: [{ productoId: ID_INEXISTENTE, cantidad: 1 }],
      });

    expect(respuesta.status).toBe(401);
  });
});

describe("Venta y compra de varios productos (criterios 1, 3 y 4)", () => {
  test("una venta de tres productos genera un movimiento negativo por renglón y descuenta cada stock", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 20 });
    const b = await crearProducto(tienda.cookie, { stockActual: 20 });
    const c = await crearProducto(tienda.cookie, { stockActual: 20 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 2, salon), renglon(b, 3, salon), renglon(c, 4, salon)],
    });

    expect(respuesta.status).toBe(201);
    expect(Object.keys(respuesta.body)).toEqual(["renglones"]);
    expect(respuesta.body.renglones).toHaveLength(3);

    const [ra, rb, rc] = respuesta.body.renglones;
    expect(Object.keys(ra).sort()).toEqual(["movimiento", "stock"]);
    expect([ra, rb, rc].map((r) => r.movimiento.tipo)).toEqual(["venta", "venta", "venta"]);
    expect([ra, rb, rc].map((r) => r.movimiento.cantidad)).toEqual([-2, -3, -4]);
    expect([ra, rb, rc].map((r) => r.stock.cantidad)).toEqual([18, 17, 16]);

    for (const r of [ra, rb, rc]) {
      expect(r.movimiento.usuarioId).toBe(tienda.usuarioId);
      expect(r.movimiento.comercioId).toBe(tienda.comercioId);
      expect(r.movimiento.proveedorId).toBeNull();
    }

    expect(await leerStock(a.id, salon)).toBe(18);
    expect(await leerStock(b.id, salon)).toBe(17);
    expect(await leerStock(c.id, salon)).toBe(16);
  });

  test("una compra suma, guarda el proveedor una vez para toda la operación y crea la fila de stock que no existía", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 20 });
    const b = await crearProducto(tienda.cookie, { stockActual: 20 });

    // `a` nunca tuvo stock en el depósito: la compra crea esa fila.
    expect(await leerStock(a.id, deposito)).toBeNull();

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      proveedorId: proveedor,
      renglones: [renglon(a, 5, deposito), renglon(b, 6, salon)],
    });

    expect(respuesta.status).toBe(201);
    const [ra, rb] = respuesta.body.renglones;
    expect([ra.movimiento.cantidad, rb.movimiento.cantidad]).toEqual([5, 6]);
    expect([ra.movimiento.tipo, rb.movimiento.tipo]).toEqual(["compra", "compra"]);
    expect([ra.movimiento.proveedorId, rb.movimiento.proveedorId]).toEqual([
      proveedor,
      proveedor,
    ]);

    expect(await leerStock(a.id, deposito)).toBe(5);
    expect(await leerStock(a.id, salon)).toBe(20);
    expect(await leerStock(b.id, salon)).toBe(26);
  });

  test("una compra sin proveedor se registra con proveedorId null", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      renglones: [renglon(a, 1, salon)],
    });

    expect(respuesta.status).toBe(201);
    expect(respuesta.body.renglones[0].movimiento.proveedorId).toBeNull();
  });

  test("la respuesta respeta el orden en que llegaron los renglones, aunque se apliquen en otro", async () => {
    const productos = await Promise.all(
      [1, 2, 3, 4].map(() => crearProducto(tienda.cookie, { stockActual: 10 })),
    );
    // De mayor a menor id: el orden inverso al que se aplican.
    const desordenados = [...productos].sort((x, y) => (x.id < y.id ? 1 : -1));

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: desordenados.map((p, i) => renglon(p, i + 1, salon)),
    });

    expect(respuesta.status).toBe(201);
    expect(respuesta.body.renglones.map((r) => r.movimiento.productoId)).toEqual(
      desordenados.map((p) => p.id),
    );
    expect(respuesta.body.renglones.map((r) => r.movimiento.cantidad)).toEqual([
      -1, -2, -3, -4,
    ]);
  });

  test("ids en mayúsculas funcionan y cuentan como el mismo producto y la misma ubicación", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 10 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [
        { productoId: a.id.toUpperCase(), cantidad: 4, ubicacionId: salon.toUpperCase() },
        { productoId: a.id, cantidad: 6, ubicacionId: salon },
      ],
    });

    expect(respuesta.status).toBe(201);
    expect(respuesta.body.renglones.map((r) => r.stock.cantidad)).toEqual([6, 0]);
    expect(await leerStock(a.id, salon)).toBe(0);
  });

  test("con una sola ubicación no hace falta mandarla (igual que HU-13)", async () => {
    const a = await crearProducto(unaSola.cookie, { stockActual: 10 });
    const b = await crearProducto(unaSola.cookie, { stockActual: 10 });

    const respuesta = await operar(unaSola.cookie, {
      tipo: "venta",
      renglones: [{ productoId: a.id, cantidad: 1 }, renglon(b, 2, b.stock.ubicacionId)],
    });

    expect(respuesta.status).toBe(201);
    expect(respuesta.body.renglones[0].movimiento.ubicacionId).toBe(a.stock.ubicacionId);
    expect(await leerStock(a.id, a.stock.ubicacionId)).toBe(9);
    expect(await leerStock(b.id, b.stock.ubicacionId)).toBe(8);
  });
});

describe("Todo o nada (criterio 2)", () => {
  test("si el último renglón no tiene stock: 409 con su posición, ningún movimiento nuevo y los saldos intactos", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 20 });
    const b = await crearProducto(tienda.cookie, { stockActual: 20 });
    const c = await crearProducto(tienda.cookie, { stockActual: 3 });
    const ids = [a.id, b.id, c.id];
    const antes = await contarMovimientos(ids);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 2, salon), renglon(b, 3, salon), renglon(c, 5, salon)],
    });

    expect(respuesta.status).toBe(409);
    expect(respuesta.body).toEqual({
      error: "Stock insuficiente: hay 3 unidades disponibles y se intentan descontar 5",
      renglon: 2,
    });
    expect(await contarMovimientos(ids)).toBe(antes);
    expect(await leerStock(a.id, salon)).toBe(20);
    expect(await leerStock(b.id, salon)).toBe(20);
    expect(await leerStock(c.id, salon)).toBe(3);
  });

  test("si el primer renglón trae un producto que no existe: 404 con su posición y nada escrito", async () => {
    const b = await crearProducto(tienda.cookie, { stockActual: 20 });
    const antes = await contarMovimientos([b.id]);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [
        { productoId: ID_INEXISTENTE, cantidad: 1, ubicacionId: salon },
        renglon(b, 1, salon),
      ],
    });

    expect(respuesta.status).toBe(404);
    expect(respuesta.body).toEqual({ error: "El producto no existe", renglon: 0 });
    expect(await contarMovimientos([b.id])).toBe(antes);
  });

  test("una compra que desborda el saldo da 409 con su posición y no deja ni la fila de stock nueva del otro renglón", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 5 });
    const b = await crearProducto(tienda.cookie, { stockActual: 1 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      renglones: [renglon(a, 10, deposito), renglon(b, 2147483647, salon)],
    });

    expect(respuesta.status).toBe(409);
    expect(respuesta.body.renglon).toBe(1);
    // La fila de `a` en el deposito se creo dentro de la transaccion: el
    // rollback se la lleva.
    expect(await leerStock(a.id, deposito)).toBeNull();
    expect(await leerStock(b.id, salon)).toBe(1);
  });
});

describe("Validación del cuerpo", () => {
  test.each([
    // `undefined` y no omitirlo: el `...cuerpo` de abajo tiene que pisar la
    // lista que trae la base. En JSON, undefined no viaja.
    ["sin renglones", { tipo: "venta", renglones: undefined }],
    ["con la lista vacía", { tipo: "venta", renglones: [] }],
    ["con un ajuste", { tipo: "ajuste" }],
    ["con una merma", { tipo: "merma" }],
    ["con una transferencia", { tipo: "transferencia" }],
    ["con un tipo inexistente", { tipo: "devolucion" }],
  ])("rechaza con 400 y sin renglon una operación %s", async (_caso, cuerpo) => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      renglones: [renglon(a, 1, salon)],
      ...cuerpo,
    });

    expect(respuesta.status).toBe(400);
    expect(Object.keys(respuesta.body)).toEqual(["error"]);
  });

  test(`más de ${RENGLONES_MAXIMOS} renglones da 400`, async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: Array.from({ length: RENGLONES_MAXIMOS + 1 }, () =>
        renglon(a, 1, salon),
      ),
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.error).toBe(
      `La operación no puede tener más de ${RENGLONES_MAXIMOS} renglones`,
    );
    expect(respuesta.body.renglon).toBeUndefined();
  });

  test.each([
    ["cero", 0],
    ["negativa", -1],
    ["decimal", 1.5],
    ["en texto", "2"],
  ])("una cantidad %s da 400 con la posición del renglón", async (_caso, cantidad) => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 1, salon), renglon(a, cantidad, salon)],
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.renglon).toBe(1);
  });

  test("un renglón null da 400 con su posición, no 500", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 1, salon), null],
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body.renglon).toBe(1);
  });

  test("sin ubicación en un comercio con varias: 400 en el primer renglón que la omite", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [
        renglon(a, 1, salon),
        { productoId: a.id, cantidad: 1 },
        { productoId: a.id, cantidad: 1 },
      ],
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body).toEqual({
      error: "Se requiere indicar la ubicación: el comercio tiene más de una",
      renglon: 1,
    });
  });

  test("un proveedor en una venta da 400 sin renglon", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      proveedorId: proveedor,
      renglones: [renglon(a, 1, salon)],
    });

    expect(respuesta.status).toBe(400);
    expect(respuesta.body).toEqual({ error: "El proveedor solo se indica en una compra" });
  });
});

describe("Aislamiento entre comercios (multi-tenant)", () => {
  test("un producto de otro comercio da 404 con su posición y no se mueve nada", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 10 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 1, salon), renglon(productoAjeno, 1, salon)],
    });

    expect(respuesta.status).toBe(404);
    expect(respuesta.body).toEqual({ error: "El producto no existe", renglon: 1 });
    expect(await leerStock(a.id, salon)).toBe(10);
    expect(await leerStock(productoAjeno.id, ubicacionAjena)).toBe(50);
  });

  test("un producto dado de baja da 404 con su posición", async () => {
    const a = await crearProducto(tienda.cookie);
    const baja = await crearProducto(tienda.cookie);
    const borrado = await request(app)
      .delete(`/api/productos/${baja.id}`)
      .set("Cookie", tienda.cookie);
    expect(borrado.status).toBe(204);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      renglones: [renglon(a, 1, salon), renglon(baja, 1, salon)],
    });

    expect(respuesta.status).toBe(404);
    expect(respuesta.body.renglon).toBe(1);
  });

  test("una ubicación de otro comercio da 404 con su posición", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      renglones: [renglon(a, 1, salon), renglon(a, 1, ubicacionAjena)],
    });

    expect(respuesta.status).toBe(404);
    expect(respuesta.body).toEqual({ error: "La ubicación no existe", renglon: 1 });
  });

  test("un proveedor de otro comercio da 404 sin renglon", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      proveedorId: proveedorAjeno,
      renglones: [renglon(a, 1, salon)],
    });

    expect(respuesta.status).toBe(404);
    expect(respuesta.body).toEqual({ error: "El proveedor no existe" });
  });

  test("un proveedor dado de baja da 404 sin renglon", async () => {
    const a = await crearProducto(tienda.cookie);
    const deBaja = await crearProveedor(tienda.cookie);
    const borrado = await request(app)
      .delete(`/api/proveedores/${deBaja}`)
      .set("Cookie", tienda.cookie);
    expect(borrado.status).toBe(204);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      proveedorId: deBaja,
      renglones: [renglon(a, 1, salon)],
    });

    expect(respuesta.status).toBe(404);
    expect(respuesta.body.renglon).toBeUndefined();
  });

  test("un comercioId o usuarioId en el body se ignoran: valen los de la sesión", async () => {
    const a = await crearProducto(tienda.cookie);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      comercioId: otra.comercioId,
      usuarioId: otra.usuarioId,
      renglones: [{ ...renglon(a, 1, salon), comercioId: otra.comercioId }],
    });

    expect(respuesta.status).toBe(201);
    expect(respuesta.body.renglones[0].movimiento.comercioId).toBe(tienda.comercioId);
    expect(respuesta.body.renglones[0].movimiento.usuarioId).toBe(tienda.usuarioId);
  });
});

describe("El mismo producto en varios renglones", () => {
  test("entra si el stock alcanza para la suma: un movimiento por renglón", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 10 });
    const antes = await contarMovimientos([a.id]);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 4, salon), renglon(a, 6, salon)],
    });

    expect(respuesta.status).toBe(201);
    expect(respuesta.body.renglones.map((r) => r.movimiento.cantidad)).toEqual([-4, -6]);
    // Cada uno con el saldo que quedo despues de ese renglon.
    expect(respuesta.body.renglones.map((r) => r.stock.cantidad)).toEqual([6, 0]);
    expect(await contarMovimientos([a.id])).toBe(antes + 2);
    expect(await leerStock(a.id, salon)).toBe(0);
  });

  test("se rechaza si la suma supera el stock, y el error apunta al renglón que no entra", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 10 });
    const b = await crearProducto(tienda.cookie, { stockActual: 10 });
    const antes = await contarMovimientos([a.id, b.id]);

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 4, salon), renglon(b, 1, salon), renglon(a, 7, salon)],
    });

    expect(respuesta.status).toBe(409);
    expect(respuesta.body).toEqual({
      error: "Stock insuficiente: hay 6 unidades disponibles y se intentan descontar 7",
      renglon: 2,
    });
    expect(await contarMovimientos([a.id, b.id])).toBe(antes);
    expect(await leerStock(a.id, salon)).toBe(10);
  });

  test("en dos ubicaciones distintas mueve dos filas de stock distintas", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 10 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      renglones: [renglon(a, 2, salon), renglon(a, 3, deposito)],
    });

    expect(respuesta.status).toBe(201);
    expect(await leerStock(a.id, salon)).toBe(12);
    expect(await leerStock(a.id, deposito)).toBe(3);
  });
});

describe("Invariante del modelo híbrido (criterio 3)", () => {
  test("STOCK = SUM(MOVIMIENTO) en cada fila, después de operaciones aceptadas y rechazadas", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 10 });
    const b = await crearProducto(tienda.cookie, { stockActual: 10 });

    const pasos = [
      { tipo: "compra", renglones: [renglon(a, 5, salon), renglon(b, 7, deposito)] },
      { tipo: "venta", renglones: [renglon(a, 3, salon), renglon(b, 99, salon)] },
      { tipo: "venta", renglones: [renglon(b, 2, deposito), renglon(a, 1, salon), renglon(a, 1, salon)] },
      { tipo: "compra", renglones: [renglon(a, 1, salon), renglon(b, 2147483647, deposito)] },
    ];
    const estados = [];
    for (const paso of pasos) {
      estados.push((await operar(tienda.cookie, paso)).status);
    }

    expect(estados).toEqual([201, 409, 201, 409]);
    expect(await leerStock(a.id, salon)).toBe(10 + 5 - 1 - 1);
    expect(await leerStock(b.id, deposito)).toBe(7 - 2);

    const revision = await revisarInvariante([a.id, b.id]);
    expect(revision.filas).toBe(3);
    expect(revision.descuadradas).toEqual([]);
  });
});

describe("Concurrencia: nunca un 500, nunca stock negativo", () => {
  // Un deadlock depende de como se intercalen las transacciones: se repite cada
  // carrera para que no pase de casualidad.
  const RONDAS = 8;

  test(
    "dos operaciones con los mismos productos en orden inverso",
    async () => {
      const productos = await Promise.all(
        [1, 2, 3].map(() => crearProducto(tienda.cookie, { stockActual: 100 })),
      );
      const ida = productos.map((p) => renglon(p, 1, salon));
      const vuelta = [...ida].reverse();

      for (let ronda = 0; ronda < RONDAS; ronda += 1) {
        const respuestas = await Promise.all([
          operar(tienda.cookie, { tipo: "venta", renglones: ida }),
          operar(tienda.cookie, { tipo: "venta", renglones: vuelta }),
        ]);
        expect(respuestas.map((r) => r.status)).toEqual([201, 201]);
      }

      for (const p of productos) {
        expect(await leerStock(p.id, salon)).toBe(100 - 2 * RONDAS);
      }
      expect((await revisarInvariante(productos.map((p) => p.id))).descuadradas).toEqual([]);
    },
    TIMEOUT_CONCURRENCIA,
  );

  test(
    "dos compras en orden inverso a una ubicación donde las filas de stock todavía no existen",
    async () => {
      const a = await crearProducto(tienda.cookie, { stockActual: 1 });
      const b = await crearProducto(tienda.cookie, { stockActual: 1 });

      for (let ronda = 0; ronda < RONDAS; ronda += 1) {
        // Una ubicacion nueva por vuelta: ninguno de los dos productos tiene
        // fila ahi, asi que no hay nada que bloquear de antemano y la crea el
        // upsert de cada compra.
        const nueva = await crearUbicacion(tienda.cookie, `Galpón ${SUFIJO} ${ronda}`);

        const respuestas = await Promise.all([
          operar(tienda.cookie, {
            tipo: "compra",
            renglones: [renglon(a, 1, nueva), renglon(b, 1, nueva)],
          }),
          operar(tienda.cookie, {
            tipo: "compra",
            renglones: [renglon(b, 1, nueva), renglon(a, 1, nueva)],
          }),
        ]);

        expect(respuestas.map((r) => r.status)).toEqual([201, 201]);
        expect(await leerStock(a.id, nueva)).toBe(2);
        expect(await leerStock(b.id, nueva)).toBe(2);
      }
    },
    TIMEOUT_CONCURRENCIA,
  );

  test(
    "dos operaciones con los mismos productos desde ubicaciones distintas",
    async () => {
      const a = await crearProducto(tienda.cookie, { stockActual: 50, umbralMinimo: 5 });
      const b = await crearProducto(tienda.cookie, { stockActual: 50, umbralMinimo: 5 });
      await operar(tienda.cookie, {
        tipo: "compra",
        renglones: [renglon(a, 50, deposito), renglon(b, 50, deposito)],
      });

      for (let ronda = 0; ronda < RONDAS; ronda += 1) {
        const respuestas = await Promise.all([
          operar(tienda.cookie, {
            tipo: "venta",
            renglones: [renglon(a, 1, salon), renglon(b, 1, salon)],
          }),
          operar(tienda.cookie, {
            tipo: "venta",
            renglones: [renglon(b, 1, deposito), renglon(a, 1, deposito)],
          }),
        ]);
        expect(respuestas.map((r) => r.status)).toEqual([201, 201]);
      }

      expect((await revisarInvariante([a.id, b.id])).descuadradas).toEqual([]);
    },
    TIMEOUT_CONCURRENCIA,
  );

  test(
    "una operación contra ventas sueltas (HU-13) y una transferencia (HU-12) de los mismos productos",
    async () => {
      const a = await crearProducto(tienda.cookie, { stockActual: 100 });
      const b = await crearProducto(tienda.cookie, { stockActual: 100 });
      await operar(tienda.cookie, {
        tipo: "compra",
        renglones: [renglon(a, 100, deposito), renglon(b, 100, deposito)],
      });

      for (let ronda = 0; ronda < RONDAS; ronda += 1) {
        const respuestas = await Promise.all([
          operar(tienda.cookie, {
            tipo: "venta",
            renglones: [renglon(b, 1, salon), renglon(a, 1, deposito)],
          }),
          moverSuelto(tienda.cookie, {
            productoId: a.id,
            tipo: "venta",
            cantidad: 1,
            ubicacionId: salon,
          }),
          moverSuelto(tienda.cookie, {
            productoId: b.id,
            tipo: "venta",
            cantidad: 1,
            ubicacionId: deposito,
          }),
          transferir(tienda.cookie, {
            productoId: a.id,
            ubicacionOrigenId: deposito,
            ubicacionDestinoId: salon,
            cantidad: 1,
          }),
        ]);
        expect(respuestas.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      }

      // Cada vuelta: `a` pierde 2 (operacion + venta suelta), `b` pierde 2.
      const total = async (p) =>
        (await leerStock(p.id, salon)) + (await leerStock(p.id, deposito));
      expect(await total(a)).toBe(200 - 2 * RONDAS);
      expect(await total(b)).toBe(200 - 2 * RONDAS);
      expect((await revisarInvariante([a.id, b.id])).descuadradas).toEqual([]);
    },
    TIMEOUT_CONCURRENCIA,
  );

  test(
    "dos operaciones por las últimas unidades: una entra y la otra recibe 409 con el renglón",
    async () => {
      for (let ronda = 0; ronda < 4; ronda += 1) {
        const escaso = await crearProducto(tienda.cookie, { stockActual: 5 });
        const otro = await crearProducto(tienda.cookie, { stockActual: 10 });

        const respuestas = await Promise.all([
          operar(tienda.cookie, {
            tipo: "venta",
            renglones: [renglon(escaso, 5, salon), renglon(otro, 1, salon)],
          }),
          operar(tienda.cookie, {
            tipo: "venta",
            renglones: [renglon(otro, 1, salon), renglon(escaso, 5, salon)],
          }),
        ]);

        expect(respuestas.map((r) => r.status).sort()).toEqual([201, 409]);
        const rechazada = respuestas.findIndex((r) => r.status === 409);
        // En la primera operacion `escaso` es el renglon 0; en la segunda, el 1.
        expect(respuestas[rechazada].body.renglon).toBe(rechazada === 0 ? 0 : 1);

        expect(await leerStock(escaso.id, salon)).toBe(0);
        expect(await leerStock(otro.id, salon)).toBe(9);
        const revision = await revisarInvariante([escaso.id, otro.id]);
        expect(revision.negativas).toEqual([]);
        expect(revision.descuadradas).toEqual([]);
      }
    },
    TIMEOUT_CONCURRENCIA,
  );
});

describe("Alertas de reposición (criterio 5, HU-17)", () => {
  test("una alerta por cada producto que cruza el umbral, con el movimiento que la disparó", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 12, umbralMinimo: 10 });
    const b = await crearProducto(tienda.cookie, { stockActual: 12, umbralMinimo: 10 });
    const c = await crearProducto(tienda.cookie, { stockActual: 20, umbralMinimo: 2 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 5, salon), renglon(b, 2, salon), renglon(c, 1, salon)],
    });

    expect(respuesta.status).toBe(201);

    const [alertaA] = await activasDe(a.id);
    const [alertaB] = await activasDe(b.id);
    expect(await activasDe(a.id)).toHaveLength(1);
    expect(await activasDe(b.id)).toHaveLength(1);
    expect(await activasDe(c.id)).toHaveLength(0);

    expect(alertaA.movimientoId).toBe(respuesta.body.renglones[0].movimiento.id);
    expect(alertaA.stockAlGenerar).toBe(7);
    expect(alertaB.movimientoId).toBe(respuesta.body.renglones[1].movimiento.id);
    expect(alertaB.stockAlGenerar).toBe(10);
  });

  test("un producto repetido que cruza el umbral deja una sola alerta, con el stock final y su último movimiento", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 15, umbralMinimo: 10 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 3, salon), renglon(a, 3, salon)],
    });

    expect(respuesta.status).toBe(201);
    const filas = await alertasDe(a.id);
    expect(filas).toHaveLength(1);
    expect(filas[0].estado).toBe("activa");
    expect(filas[0].stockAlGenerar).toBe(9);
    expect(filas[0].movimientoId).toBe(respuesta.body.renglones[1].movimiento.id);
  });

  test("una compra de varios productos cierra sus alertas", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 12, umbralMinimo: 10 });
    const b = await crearProducto(tienda.cookie, { stockActual: 12, umbralMinimo: 10 });
    await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 5, salon), renglon(b, 5, salon)],
    });
    expect(await activasDe(a.id)).toHaveLength(1);
    expect(await activasDe(b.id)).toHaveLength(1);

    const respuesta = await operar(tienda.cookie, {
      tipo: "compra",
      renglones: [renglon(a, 20, salon), renglon(b, 20, deposito)],
    });

    expect(respuesta.status).toBe(201);
    expect(await activasDe(a.id)).toHaveLength(0);
    expect(await activasDe(b.id)).toHaveLength(0);
    expect((await alertasDe(a.id))[0].estado).toBe("resuelta");
  });

  test("una operación rechazada no crea ninguna alerta", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 12, umbralMinimo: 10 });
    const b = await crearProducto(tienda.cookie, { stockActual: 1 });

    const respuesta = await operar(tienda.cookie, {
      tipo: "venta",
      renglones: [renglon(a, 5, salon), renglon(b, 5, salon)],
    });

    expect(respuesta.status).toBe(409);
    expect(await alertasDe(a.id)).toHaveLength(0);
  });
});

describe("El movimiento suelto sigue igual (criterio 6, HU-13)", () => {
  test("POST /api/movimientos responde como antes y sus errores no traen renglon", async () => {
    const a = await crearProducto(tienda.cookie, { stockActual: 5 });

    const ok = await moverSuelto(tienda.cookie, {
      productoId: a.id,
      tipo: "venta",
      cantidad: 2,
      ubicacionId: salon,
    });
    expect(ok.status).toBe(201);
    expect(Object.keys(ok.body).sort()).toEqual(["alerta", "movimiento", "stock"]);

    const rechazado = await moverSuelto(tienda.cookie, {
      productoId: a.id,
      tipo: "venta",
      cantidad: 99,
      ubicacionId: salon,
    });
    expect(rechazado.status).toBe(409);
    expect(Object.keys(rechazado.body)).toEqual(["error"]);
  });
});
