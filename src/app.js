import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import swaggerJsdoc from "swagger-jsdoc";
import swaggerUi from "swagger-ui-express";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./lib/auth.js";
import { auditarCambios } from "./middlewares/auditoria.middleware.js";
import { bloquearOrganizacionDirecta } from "./middlewares/auth.middleware.js";
import comerciosRoutes from "./routes/comercios.routes.js";
import alertasRoutes from "./routes/alertas.routes.js";
import asistenteRoutes from "./routes/asistente.routes.js";
import auditoriaRoutes from "./routes/auditoria.routes.js";
import configuracionRoutes from "./routes/configuracion.routes.js";
import datosPersonalesRoutes from "./routes/datosPersonales.routes.js";
import invitacionesRoutes from "./routes/invitaciones.routes.js";
import kpisRoutes from "./routes/kpis.routes.js";
import miembrosRoutes from "./routes/miembros.routes.js";
import movimientosRoutes from "./routes/movimientos.routes.js";
import productosRoutes from "./routes/productos.routes.js";
import proveedoresRoutes from "./routes/proveedores.routes.js";
import pushRoutes from "./routes/push.routes.js";
import reportesRoutes from "./routes/reportes.routes.js";
import transferenciasRoutes from "./routes/transferencias.routes.js";
import ubicacionesRoutes from "./routes/ubicaciones.routes.js";

export const app = express();

const origenesPermitidos = (
  process.env.TRUSTED_ORIGINS || "http://localhost:5173"
)
  .split(",")
  .map((origen) => origen.trim())
  .filter(Boolean);

/**
 * Cabeceras de seguridad (HU-31, RNF4).
 *
 * Va antes que todo lo demas para que aplique tambien a las respuestas de
 * error. Lo mas importante que aporta:
 *
 * - HSTS: le dice al navegador que a este dominio solo se entra por HTTPS,
 *   aunque el usuario escriba http://. Sin esto, el primer pedido de cada
 *   visita puede viajar en claro.
 * - `X-Content-Type-Options: nosniff`: evita que el navegador adivine el tipo
 *   de un archivo e interprete como script algo que no lo es.
 * - Se oculta `X-Powered-By`, que hoy anuncia "Express" a cualquiera.
 *
 * `contentSecurityPolicy` queda apagado porque esta API no sirve HTML: la CSP
 * la define el Frontend, que es quien lo hace. Y `crossOriginResourcePolicy`
 * se abre porque el Frontend vive en otro origen en produccion.
 */
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);

// `credentials: true` es obligatorio: la sesion de Better Auth viaja en cookie,
// y sin esto el navegador no la manda desde el Frontend.
//
// `exposedHeaders`: el Frontend vive en otro origen, y el navegador solo le
// deja leer por JS un punado de headers "simples". Sin esto, la descarga de un
// reporte PDF (HU-25) no puede leer el nombre del archivo.
app.use(
  cors({
    origin: origenesPermitidos,
    credentials: true,
    exposedHeaders: ["Content-Disposition"],
  }),
);

/**
 * @openapi
 * /api/auth/sign-up/email:
 *   post:
 *     summary: Registro de un usuario propietario (HU-1)
 *     description: >
 *       Crea la cuenta y, en la misma operacion, todo lo que hace falta para
 *       que el usuario sea propietario de un comercio: la `organization` que
 *       actua de tenant, la fila en `member` con rol `propietario` (RF9) y el
 *       `comercio` con datos por defecto, que se completan luego en HU-6.
 *
 *
 *       La contrasena se guarda con hash bcrypt de 12 rondas, nunca en texto
 *       plano (RNF4). El registro deja la sesion iniciada.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, password]
 *             properties:
 *               name:
 *                 type: string
 *                 example: Comercio de Ana
 *               email:
 *                 type: string
 *                 format: email
 *               password:
 *                 type: string
 *                 minLength: 8
 *     responses:
 *       200:
 *         description: Cuenta creada. Devuelve el usuario y setea la cookie de sesion.
 *       403:
 *         description: >
 *           El registro esta cerrado y el correo no esta habilitado
 *           (`REGISTRO_NO_HABILITADO`, T-27). En produccion solo se registra
 *           un correo de `CORREOS_HABILITADOS` o alguien con una invitacion
 *           vigente; fuera de produccion el registro queda abierto, salvo
 *           `REGISTRO_ABIERTO=false`. No se crea nada en la base.
 *       422:
 *         description: >
 *           El correo ya esta registrado
 *           (`USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`).
 *
 * /api/auth/sign-in/email:
 *   post:
 *     summary: Inicio de sesion (HU-2)
 *     description: >
 *       Valida las credenciales y devuelve una cookie de sesion HttpOnly.
 *
 *
 *       La sesion caduca por inactividad: vive 8 horas desde la ultima
 *       actividad y se renueva como mucho una vez por hora mientras se sigue
 *       usando la app.
 *
 *
 *       Un correo inexistente y una contrasena incorrecta devuelven la misma
 *       respuesta, para que no se pueda averiguar que correos estan
 *       registrados probando de a uno.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               password:
 *                 type: string
 *     responses:
 *       200:
 *         description: Sesion iniciada. Devuelve el usuario y setea la cookie.
 *       401:
 *         description: Credenciales invalidas.
 *
 * /api/auth/request-password-reset:
 *   post:
 *     summary: Pedir el correo de recuperacion de contrasena (HU-3)
 *     description: >
 *       Manda un correo con un link para elegir una contrasena nueva. El link
 *       apunta al Frontend (`/restablecer?token=...`), vence en una hora y se
 *       puede usar una sola vez.
 *
 *
 *       **Responde 200 siempre**, exista o no el correo. Es a proposito: si
 *       contestara distinto para uno registrado y para uno que no, alcanzaria
 *       con probar de a uno para averiguar quienes tienen cuenta.
 *
 *
 *       Mientras no haya un dominio verificado en Resend, el envio real solo
 *       funciona hacia la casilla de la cuenta de Resend. En los demas casos el
 *       correo no se pierde: sale entero por la consola del backend, con el
 *       link adentro.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: Pedido recibido. No dice si el correo existe.
 *
 * /api/auth/reset-password:
 *   post:
 *     summary: Elegir la contrasena nueva con el token del correo (HU-3)
 *     description: >
 *       Cambia la contrasena y **cierra todas las sesiones abiertas** de esa
 *       cuenta. Es la mitad que suele faltar: si alguien recupera la cuenta
 *       porque se la habian tomado, cambiar la clave no sirve de nada mientras
 *       la sesion del intruso siga viva.
 *
 *
 *       El token se usa una sola vez y vence en una hora.
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [newPassword, token]
 *             properties:
 *               newPassword:
 *                 type: string
 *                 minLength: 8
 *                 maxLength: 72
 *               token:
 *                 type: string
 *     responses:
 *       200:
 *         description: Contrasena cambiada. Hay que volver a iniciar sesion.
 *       400:
 *         description: El token es invalido, ya se uso o vencio.
 *
 * /api/auth/sign-out:
 *   post:
 *     summary: Cierre de sesion (HU-2)
 *     description: Invalida la sesion actual y borra la cookie.
 *     tags: [Auth]
 *     responses:
 *       200:
 *         description: Sesion cerrada.
 *
 * /api/auth/{ruta}:
 *   post:
 *     summary: Resto de los endpoints de autenticacion (Better Auth)
 *     description: >
 *       Better Auth expone aca el resto del ciclo de sesion (login, logout,
 *       recuperacion de contrasena, `get-session`).
 *
 *
 *       **`organization/*` esta cerrado (HU-32)**: responde siempre 403. El
 *       equipo se administra por `/api/miembros`, que valida el rol con la
 *       matriz de permisos; los endpoints del plugin la salteaban.
 *     tags: [Auth]
 *     parameters:
 *       - in: path
 *         name: ruta
 *         required: true
 *         schema: { type: string }
 *         description: "Ruta interna de Better Auth, por ejemplo: sign-in/email"
 *     responses:
 *       200:
 *         description: Respuesta del endpoint de Better Auth
 *       403:
 *         description: >
 *           La ruta es de `organization/*`
 *           (`El rol no tiene permiso para esta accion`)
 */
// Tiene que ir ANTES del handler de Better Auth, que si no responde primero.
// Tampoco lee el body, asi que no rompe el orden con express.json().
app.use("/api/auth", bloquearOrganizacionDirecta);

// Va montado ANTES de express.json(): Better Auth necesita leer el body crudo.
// Si se invierte el orden, todos los POST de auth fallan sin error claro.
app.all("/api/auth/{*any}", toNodeHandler(auth));

app.use(express.json());

const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: "3.0.0",
    info: {
      title: "API — Gestión Comercial PyME",
      version: "1.0.0",
      description: "Documentación de la API del backend",
    },
    // Un solo servidor a proposito.
    //
    // Antes habia dos ("/" directo y "/api" por Nginx) porque el proxy
    // strippeaba el prefijo /api y las rutas terminaban siendo distintas en
    // cada entorno. Con el proxy_pass sin barra final (ver el PR de
    // Infraestructura) las URLs son identicas con y sin Docker, asi que una
    // sola entrada alcanza. Si se volvieran a poner las dos, elegir "/api"
    // convertiria /api/auth/x en /api/api/auth/x y daria 404.
    servers: [{ url: "/", description: "Base de la API" }],
  },
  apis: ["./src/app.js", "./src/routes/*.js"],
});

app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));

/**
 * @openapi
 * /health:
 *   get:
 *     summary: Chequeo de salud del servidor
 *     responses:
 *       200:
 *         description: El servidor está funcionando
 */
app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// Van montadas en /api porque cada una define su propia ruta completa
// (/mis-datos, /mi-cuenta): son de la persona, no de un recurso del comercio.
//
// Quedan ARRIBA de `auditarCambios`, y eso es a proposito. `DELETE
// /api/mi-cuenta` anonimiza la auditoria de esa persona; si ademas pasara por
// el middleware, al terminar la respuesta se escribiria un evento nuevo con su
// correo real y volveria a entrar el dato que se acaba de borrar. La baja
// quedaria registrada dejando rastro de quien la pidio, que es exactamente lo
// contrario de lo que pide el derecho de supresion (HU-31, Ley 25.326).
app.use("/api", datosPersonalesRoutes);

// Va antes de TODAS las rutas de negocio: engancha el final de cada respuesta
// para dejar constancia de lo que cambio (HU-5). Cubre tambien los endpoints
// que agreguen los demas, sin que tengan que acordarse de llamarlo.
//
// El orden importa y es facil de romper sin darse cuenta: lo que se monte
// arriba de esta linea queda sin auditar. Al mergear HU-4, git dejo estas
// rutas por encima sin marcar conflicto, y eso habria dejado justamente las
// operaciones sobre personas —invitar, cambiar un rol, quitar a alguien— fuera
// del registro. Cualquier ruta nueva va DEBAJO.
app.use(auditarCambios);

app.use("/api/miembros", miembrosRoutes);
app.use("/api/invitaciones", invitacionesRoutes);
app.use("/api/comercio", comerciosRoutes);
app.use("/api/auditoria", auditoriaRoutes);
app.use("/api/ubicaciones", ubicacionesRoutes);
app.use("/api/configuracion", configuracionRoutes);
app.use("/api/productos", productosRoutes);
app.use("/api/proveedores", proveedoresRoutes);
app.use("/api/movimientos", movimientosRoutes);
app.use("/api/transferencias", transferenciasRoutes);
app.use("/api/alertas", alertasRoutes);
app.use("/api/kpis", kpisRoutes);
app.use("/api/asistente", asistenteRoutes);
app.use("/api/push", pushRoutes);
app.use("/api/reportes", reportesRoutes);

// Manejador de errores: cierra la cadena para que un throw en un service no
// deje la request colgada. Va siempre ultimo.
//
// Los errores de negocio traen su propio `status` y su mensaje se devuelve tal
// cual. Un 500 es un bug: se loguea entero para poder diagnosticarlo, pero al
// cliente se le manda un mensaje generico para no filtrar detalles internos.
app.use((error, req, res, _next) => {
  const status = error.status || error.statusCode || 500;

  if (status === 500) {
    console.error(`[${req.method} ${req.originalUrl}]`, error);
  }

  res.status(status).json({
    error: status === 500 ? "Error interno del servidor" : error.message,
  });
});
