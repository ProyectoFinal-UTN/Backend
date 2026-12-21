import "dotenv/config";
import bcrypt from "bcryptjs";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { organization } from "better-auth/plugins/organization";
import { db } from "../db/client.js";
import * as schema from "../db/schema.js";
import { eq } from "drizzle-orm";
import { crearComercioParaPropietario } from "../services/comercios.service.js";
import { registrarAcceso } from "../services/auditoria.service.js";
import { aceptarInvitacion } from "../services/miembros.service.js";
import {
  altaPermitida,
  puedeTenerComercioPropio,
} from "../services/habilitacion.service.js";
import {
  MINUTOS_DE_VIGENCIA,
  enviarRecuperacion,
} from "../services/recuperacion.service.js";
import { ac, roles, ROLES } from "./permissions.js";

const PORT = process.env.PORT || 4000;

/** Coste de bcrypt. 12 rondas es el equilibrio habitual hoy entre seguridad y latencia. */
const BCRYPT_ROUNDS = 12;

/**
 * Exige que el secreto de sesiones exista y sea razonable, y corta el arranque
 * si no.
 *
 * Sin esto el fallo es silencioso y peligroso: si falta `BETTER_AUTH_SECRET`,
 * Better Auth no deja el secreto vacío sino que cae en uno hardcodeado que está
 * publicado en el código fuente de la librería, y solo se niega a arrancar si
 * `NODE_ENV === "production"` — que en nuestra imagen de Docker no está
 * definido. El backend levantaría sin errores y con las sesiones firmadas por
 * un secreto que cualquiera puede leer en GitHub.
 */
function exigirSecreto() {
  // Los tests no dependen de la configuración de la máquina que los corre.
  if (process.env.NODE_ENV === "test") {
    return "secreto-solo-para-tests-no-usar-fuera-de-jest";
  }

  const secreto = process.env.BETTER_AUTH_SECRET;

  if (!secreto) {
    throw new Error(
      "Falta BETTER_AUTH_SECRET. Copiá .env.example a .env y generá una con: openssl rand -base64 32",
    );
  }

  if (secreto.length < 32) {
    throw new Error(
      `BETTER_AUTH_SECRET es demasiado corta (${secreto.length} caracteres, mínimo 32). Generá una con: openssl rand -base64 32`,
    );
  }

  return secreto;
}

/**
 * Configuración central de Better Auth.
 *
 * Modelo multi-tenant: cada comercio es una ORGANIZATION de Better Auth, y la
 * tabla propia `comercio` le cuelga los datos del negocio 1:1 (ver
 * references/data-model.md). El rol vive en MEMBER, no en una tabla aparte.
 */
export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg", schema }),
  secret: exigirSecreto(),
  baseURL: process.env.BETTER_AUTH_URL || `http://localhost:${PORT}`,
  trustedOrigins: (process.env.TRUSTED_ORIGINS || "http://localhost:5173")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),

  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,

    // bcrypt ignora todo lo que pase de 72 bytes: dos contrasenas que
    // compartan ese prefijo son intercambiables. El default de Better Auth es
    // 128, asi que sin este tope alguien con una frase larga tendria menos
    // seguridad de la que cree. Se corta en 72 y se le avisa.
    maxPasswordLength: 72,

    // `autoSignIn` queda en su default (true) a propósito.
    //
    // Con `autoSignIn: false`, Better Auth responde a un registro con correo
    // repetido devolviendo un usuario sintético y 200, para no revelar qué
    // correos existen. Es buena práctica de seguridad, pero HU-1 pide
    // explícitamente que el sistema "no permita registrar un correo ya
    // existente y muestre un mensaje claro", y con esa respuesta genérica el
    // criterio no se puede cumplir. Dejándolo en true, el duplicado devuelve
    // 422 con USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL.
    //
    // El efecto secundario es que el registro deja la sesión iniciada, que
    // además es la UX que se espera después de crear la cuenta.
    // HU-1 pide explícitamente bcrypt (RNF4). Better Auth usa scrypt por
    // defecto, así que se enchufa el hasher propio. Cambiar esto más adelante
    // invalidaría las contraseñas ya guardadas.
    password: {
      hash: (password) => bcrypt.hash(password, BCRYPT_ROUNDS),
      verify: ({ hash, password }) => bcrypt.compare(password, hash),
    },

    /**
     * Recuperación de contraseña (HU-3).
     *
     * Better Auth genera y valida el token; acá solo se manda el correo. Se usa
     * el `token` y no la `url` que ofrece: esa pasa por el backend para
     * redirigir después, y la pantalla que pide la contraseña nueva vive en el
     * Frontend, así que el link va derecho ahí (ver `recuperacion.service.js`).
     *
     * El envío no puede tirar. Si propagara el error, quien pidió la
     * recuperación vería un fallo solo cuando el correo existe y el envío
     * falla, y eso alcanza para averiguar qué correos están registrados.
     * `enviarCorreo` devuelve si pudo o no, y no lanza.
     */
    sendResetPassword: async ({ user, token }) => {
      const { enviado, motivo } = await enviarRecuperacion({
        correo: user.email,
        token,
      });

      if (!enviado) {
        console.warn(`[auth] recuperación no enviada por correo: ${motivo}`);
      }
    },

    // Una hora. Suficiente para que alguien lo lea cuando puede, y corto para
    // que un correo viejo reenviado no siga sirviendo como llave.
    resetPasswordTokenExpiresIn: MINUTOS_DE_VIGENCIA * 60,

    /**
     * Cambiar la contraseña invalida todas las sesiones abiertas.
     *
     * Es la mitad que suele faltar: si alguien recupera la cuenta porque se la
     * habían tomado, cambiar la contraseña no sirve de nada mientras la sesión
     * del intruso siga viva. Se cierran todas y hay que volver a entrar.
     */
    revokeSessionsOnPasswordReset: true,
  },

  databaseHooks: {
    user: {
      create: {
        // Un usuario recién registrado todavía no es propietario de nada:
        // sin organization no hay tenant, sin member no hay rol, y sin
        // comercio `requireAuth` lo rechaza con 403.
        //
        // Hay dos caminos. El normal (HU-1) le crea su propio comercio. Pero
        // si se está registrando desde un link de invitación (HU-4), en vez de
        // eso se lo suma al comercio que lo invitó: un empleado de kiosco no
        // quiere su propio kiosco, y crearle uno dejaría datos basura.
        //
        // Antes de cualquiera de los dos se decide si el alta va (T-27): en
        // producción solo entra un correo habilitado o alguien con una
        // invitación vigente. Se corta acá, antes del INSERT, y no en `after`:
        // así un alta rechazada no deja ni el usuario ni el comercio.
        before: async (user, contexto) => {
          const permitida = await altaPermitida({
            correo: user.email,
            invitacionId: contexto?.body?.invitacionId,
          });

          if (!permitida) {
            throw new APIError("FORBIDDEN", {
              code: "REGISTRO_NO_HABILITADO",
              message:
                "Este correo todavía no está habilitado para crear un comercio.",
            });
          }
        },

        after: async (user, contexto) => {
          // Este hook corre DESPUES de que la transaccion del alta commitea
          // (Better Auth lo encola con queueAfterTransactionHook), asi que un
          // throw aca ya no revierte al usuario: quedaria existiendo sin
          // comercio y con 403 en todo endpoint de negocio.
          //
          // Por eso el error se loguea entero en vez de propagarse, y la
          // reparacion la hace `obtenerContextoDeComercio` en el proximo
          // pedido con sesion.
          const invitacionId = contexto?.body?.invitacionId;

          if (invitacionId) {
            try {
              await aceptarInvitacion({ invitacionId, userId: user.id });
              return;
            } catch (error) {
              // Invitación vencida, ya usada o inexistente. No se lo deja
              // colgado: sigue por el camino normal y se queda con su propio
              // comercio, que es mejor que una cuenta inservible.
              //
              // Salvo que no pueda tener uno (T-27). `before` ya dejó pasar el
              // alta porque la invitación estaba vigente, pero entre los dos
              // hooks alguien más pudo usarla: con el mismo link, otra persona
              // se llevaría un comercio sin estar habilitada. Queda sin
              // comercio, y `obtenerContextoDeComercio` tampoco se lo crea.
              if (!puedeTenerComercioPropio(user.email)) {
                console.warn(
                  `[auth] no se pudo usar la invitación ${invitacionId} de ${user.email}, y el correo no está habilitado: queda sin comercio`,
                  error.message,
                );
                return;
              }

              console.warn(
                `[auth] no se pudo usar la invitación ${invitacionId} de ${user.email}; se le crea comercio propio`,
                error.message,
              );
            }
          }

          try {
            await crearComercioParaPropietario({
              userId: user.id,
              email: user.email,
            });
          } catch (error) {
            console.error(
              `[auth] no se pudo crear el comercio de ${user.email}; se repara en el proximo pedido`,
              error,
            );
          }
        },
      },
    },

    session: {
      create: {
        // Cada sesión nueva es un acceso: es la mitad "accesos" de HU-5. El
        // middleware de auditoría no lo ve, porque el login lo resuelve Better
        // Auth por dentro y nunca pasa por `requireAuth`.
        //
        // Se dispara también al registrarse, porque el alta deja la sesión
        // iniciada. Eso es correcto: también es un acceso.
        after: async (sesion) => {
          try {
            const [datos] = await db
              .select({ correo: schema.user.email })
              .from(schema.user)
              .where(eq(schema.user.id, sesion.userId))
              .limit(1);

            await registrarAcceso({
              userId: sesion.userId,
              correo: datos?.correo,
              ip: sesion.ipAddress,
            });
          } catch (error) {
            // Que falle la auditoría no puede impedirle entrar a nadie.
            console.error("[auth] no se pudo auditar el acceso", error.message);
          }
        },
      },
    },
  },

  session: {
    // Expiración por inactividad (HU-2): la sesión vive 8 horas desde la
    // última actividad, y se renueva como mucho una vez por hora.
    expiresIn: 60 * 60 * 8,
    updateAge: 60 * 60,
  },

  plugins: [
    organization({
      ac,
      roles,
      creatorRole: ROLES.PROPIETARIO,

      // El plugin expone `organization/create` bajo /api/auth/*, y por defecto
      // deja que cualquier usuario logueado cree una organizacion y la active.
      // Esa organizacion nace sin fila en `comercio`, con lo cual `requireAuth`
      // pasaria a responder 403 en todos los endpoints de negocio: el usuario
      // se romperia su propia cuenta.
      //
      // El producto tiene un comercio por usuario y lo crea el registro, asi
      // que la via directa se cierra.
      allowUserToCreateOrganization: false,
    }),
  ],
});
