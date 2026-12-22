/**
 * Manejador de errores: cierra la cadena para que un throw en un service no
 * deje la request colgada. Se monta siempre ultimo en `app.js`.
 *
 * Los errores de negocio traen su propio `status` y su mensaje se devuelve tal
 * cual. Un 500 es un bug: se loguea entero para poder diagnosticarlo, pero al
 * cliente se le manda un mensaje generico para no filtrar detalles internos.
 *
 * `renglon` (HU-34): cuando el error es de un renglon de una operacion de
 * varios productos, el service le pone en que posicion esta (empezando en 0)
 * para que el Frontend marque cual fallo. Viaja solo en los errores del
 * cliente (4xx): un 5xx no lleva nada mas que el mensaje generico, aunque el
 * error lo traiga.
 *
 * Vive en su propio archivo, y no adentro de `app.js`, para poder probarlo
 * solo (tests/errores.middleware.test.js). Los cuatro parametros no son
 * opcionales: Express reconoce un manejador de errores por la cantidad.
 */
export function manejarErrores(error, req, res, _next) {
  const status = error.status || error.statusCode || 500;

  if (status === 500) {
    console.error(`[${req.method} ${req.originalUrl}]`, error);
  }

  const cuerpo = {
    error: status === 500 ? "Error interno del servidor" : error.message,
  };

  if (status < 500 && Number.isInteger(error.renglon)) {
    cuerpo.renglon = error.renglon;
  }

  res.status(status).json(cuerpo);
}
