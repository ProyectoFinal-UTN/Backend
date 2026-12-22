import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "@jest/globals";
import request from "supertest";
import { eq, inArray, like } from "drizzle-orm";
import { app } from "../src/app.js";
import { cerrarConexion, db } from "../src/db/client.js";
import {
  comercio,
  invitation,
  member,
  organization,
  user,
} from "../src/db/schema.js";
import {
  altaPermitida,
  correosHabilitados,
  puedeTenerComercioPropio,
  registroAbierto,
} from "../src/services/habilitacion.service.js";

/**
 * Tests de T-27 (alta de comercios con habilitación previa).
 *
 * La regla se prueba en dos niveles: el service con las variables de entorno,
 * sin base, y el registro de punta a punta contra la base, porque lo que
 * importa es que un alta rechazada no deje nada escrito y que una invitación
 * siga funcionando con el registro cerrado.
 *
 * La suite corre con NODE_ENV=test, donde el registro está abierto por
 * defecto. Cada escenario cerrado lo cierra a mano y `afterEach` devuelve las
 * variables como estaban, para no contaminar a los otros archivos de tests.
 */

const SUFIJO = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const PASSWORD = "unaClaveSegura123";
const correoDe = (etiqueta) => `test-t27-${etiqueta}-${SUFIJO}@test.local`;

const VARIABLES = ["NODE_ENV", "REGISTRO_ABIERTO", "CORREOS_HABILITADOS"];
const originales = Object.fromEntries(
  VARIABLES.map((nombre) => [nombre, process.env[nombre]]),
);

function restaurarVariables() {
  for (const nombre of VARIABLES) {
    if (originales[nombre] === undefined) {
      delete process.env[nombre];
    } else {
      process.env[nombre] = originales[nombre];
    }
  }
}

function cerrarRegistro(habilitados = "") {
  process.env.REGISTRO_ABIERTO = "false";
  process.env.CORREOS_HABILITADOS = habilitados;
}

function cookiesDe(respuesta) {
  return (respuesta.headers["set-cookie"] ?? [])
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function registrar(email, extra = {}) {
  return request(app)
    .post("/api/auth/sign-up/email")
    .send({ name: "Prueba T-27", email, password: PASSWORD, ...extra });
}

/** El rol y el comercio de un correo, o null si no existe el usuario. */
async function membresiaDe(email) {
  const [fila] = await db
    .select({
      userId: user.id,
      rol: member.role,
      organizationId: member.organizationId,
    })
    .from(user)
    .leftJoin(member, eq(member.userId, user.id))
    .where(eq(user.email, email))
    .limit(1);

  return fila ?? null;
}

afterEach(restaurarVariables);

afterAll(async () => {
  restaurarVariables();

  const patron = `%-${SUFIJO}@test.local`;

  // Las organizaciones se buscan antes de borrar los usuarios: `member` cae
  // por cascada y después no habría cómo encontrarlas.
  const creadas = await db
    .select({ organizationId: member.organizationId })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(like(user.email, patron));

  const ids = [...new Set(creadas.map((fila) => fila.organizationId))];

  if (ids.length > 0) {
    await db.delete(invitation).where(inArray(invitation.organizationId, ids));
    await db.delete(comercio).where(inArray(comercio.organizationId, ids));
  }

  await db.delete(user).where(like(user.email, patron));

  if (ids.length > 0) {
    await db.delete(organization).where(inArray(organization.id, ids));
  }

  await cerrarConexion();
});

describe("registroAbierto", () => {
  test("fuera de producción está abierto por defecto", () => {
    delete process.env.REGISTRO_ABIERTO;
    process.env.NODE_ENV = "test";

    expect(registroAbierto()).toBe(true);
  });

  test("en producción está cerrado por defecto", () => {
    delete process.env.REGISTRO_ABIERTO;
    process.env.NODE_ENV = "production";

    expect(registroAbierto()).toBe(false);
  });

  test("una variable vacía no cambia el default", () => {
    process.env.REGISTRO_ABIERTO = "  ";
    process.env.NODE_ENV = "production";

    expect(registroAbierto()).toBe(false);
  });

  test("REGISTRO_ABIERTO gana sobre el entorno", () => {
    process.env.NODE_ENV = "production";
    process.env.REGISTRO_ABIERTO = "TRUE";
    expect(registroAbierto()).toBe(true);

    process.env.NODE_ENV = "test";
    process.env.REGISTRO_ABIERTO = "false";
    expect(registroAbierto()).toBe(false);
  });
});

describe("puedeTenerComercioPropio", () => {
  test("con el registro abierto, cualquiera", () => {
    process.env.REGISTRO_ABIERTO = "true";

    expect(puedeTenerComercioPropio("quien-sea@test.local")).toBe(true);
  });

  test("con el registro cerrado, solo los habilitados, sin mayúsculas ni espacios", () => {
    cerrarRegistro(" Kiosco@Test.local , otro@test.local,, ");

    expect(correosHabilitados()).toEqual(
      new Set(["kiosco@test.local", "otro@test.local"]),
    );
    expect(puedeTenerComercioPropio("kiosco@test.local")).toBe(true);
    expect(puedeTenerComercioPropio(" KIOSCO@test.local ")).toBe(true);
    expect(puedeTenerComercioPropio("intruso@test.local")).toBe(false);
  });

  test("con el registro cerrado y sin lista, nadie", () => {
    cerrarRegistro();

    expect(puedeTenerComercioPropio("kiosco@test.local")).toBe(false);
    expect(puedeTenerComercioPropio("")).toBe(false);
    expect(puedeTenerComercioPropio(undefined)).toBe(false);
  });

  test("una invitación con id inválido no habilita el alta", async () => {
    cerrarRegistro();

    await expect(
      altaPermitida({
        correo: "intruso@test.local",
        invitacionId: "no-es-una-invitacion",
      }),
    ).resolves.toBe(false);
  });
});

describe("POST /api/auth/sign-up/email con el registro cerrado", () => {
  let dueno;
  let invitacionId;

  beforeAll(async () => {
    // El propietario que invita se registra con el registro abierto, que es
    // el default de la suite: así ya existe antes de cerrarlo.
    const email = correoDe("dueno");
    const alta = await registrar(email);
    if (alta.status !== 200) {
      throw new Error(`No se pudo registrar al propietario: ${alta.status}`);
    }
    dueno = { email, cookie: cookiesDe(alta) };

    const invitacion = await request(app)
      .post("/api/miembros/invitaciones")
      .set("Cookie", dueno.cookie)
      .send({ correo: correoDe("empleado"), rol: "empleado" });
    if (invitacion.status !== 201) {
      throw new Error(`No se pudo crear la invitación: ${invitacion.status}`);
    }
    invitacionId = invitacion.body.id;
  });

  test("rechaza un correo no habilitado y no deja nada en la base", async () => {
    cerrarRegistro(correoDe("otro-habilitado"));
    const email = correoDe("intruso");

    const respuesta = await registrar(email);

    expect(respuesta.status).toBe(403);
    expect(respuesta.body.code).toBe("REGISTRO_NO_HABILITADO");
    expect(respuesta.headers["set-cookie"]).toBeUndefined();
    expect(await membresiaDe(email)).toBeNull();
  });

  test("un correo habilitado se registra y queda como propietario", async () => {
    const email = correoDe("habilitado");
    cerrarRegistro(email.toUpperCase());

    const respuesta = await registrar(email);

    expect(respuesta.status).toBe(200);
    expect(await membresiaDe(email)).toMatchObject({ rol: "propietario" });
  });

  test("una invitación inexistente no reemplaza la habilitación", async () => {
    cerrarRegistro();
    const email = correoDe("link-falso");

    const respuesta = await registrar(email, {
      invitacionId: "00000000-0000-0000-0000-000000000000",
    });

    expect(respuesta.status).toBe(403);
    expect(respuesta.body.code).toBe("REGISTRO_NO_HABILITADO");
    expect(await membresiaDe(email)).toBeNull();
  });

  test("con una invitación vigente se suma al comercio que lo invitó", async () => {
    cerrarRegistro();
    const email = correoDe("empleado");

    const respuesta = await registrar(email, { invitacionId });

    expect(respuesta.status).toBe(200);

    const membresia = await membresiaDe(email);
    const delDueno = await membresiaDe(dueno.email);
    expect(membresia).toMatchObject({
      rol: "empleado",
      organizationId: delDueno.organizationId,
    });
  });

  test("con la invitación ya usada, se rechaza", async () => {
    cerrarRegistro();
    const email = correoDe("segundo-del-link");

    const respuesta = await registrar(email, { invitacionId });

    expect(respuesta.status).toBe(403);
    expect(await membresiaDe(email)).toBeNull();
  });

  test("a un empleado que sacaron del equipo no se le crea un comercio", async () => {
    // Se registra con una invitación y entra al comercio.
    const invitacion = await request(app)
      .post("/api/miembros/invitaciones")
      .set("Cookie", dueno.cookie)
      .send({ correo: correoDe("despedido"), rol: "empleado" });
    expect(invitacion.status).toBe(201);

    cerrarRegistro();
    const email = correoDe("despedido");
    const alta = await registrar(email, { invitacionId: invitacion.body.id });
    expect(alta.status).toBe(200);
    const cookie = cookiesDe(alta);

    // El propietario lo saca del equipo.
    const equipo = await request(app)
      .get("/api/miembros")
      .set("Cookie", dueno.cookie);
    const suyo = equipo.body.miembros.find((m) => m.correo === email);
    const baja = await request(app)
      .delete(`/api/miembros/${suyo.id}`)
      .set("Cookie", dueno.cookie);
    expect(baja.status).toBe(204);

    // Sin membresía, la reparación del alta no le arma un comercio propio.
    const despues = await request(app)
      .get("/api/miembros")
      .set("Cookie", cookie);

    expect(despues.status).toBe(403);
    expect(await membresiaDe(email)).toMatchObject({ organizationId: null });
  });
});
