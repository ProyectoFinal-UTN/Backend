import { describe, expect, jest, test } from "@jest/globals";
import { ErrorDeNegocio } from "../src/lib/errores.js";
import { manejarErrores } from "../src/middlewares/errores.middleware.js";

/**
 * Unitario del manejador de errores de la API.
 *
 * Lo que tiene que garantizar: las respuestas de siempre (`{ error }`) no
 * cambian, el `renglon` de HU-34 viaja solo en los errores del cliente, y un
 * 500 no filtra nada, aunque el error traiga datos.
 */

function respuestaFalsa() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

const req = { method: "POST", originalUrl: "/api/movimientos/operaciones" };

function manejar(error) {
  const res = respuestaFalsa();
  manejarErrores(error, req, res, () => {});
  return { status: res.status.mock.calls[0][0], cuerpo: res.json.mock.calls[0][0] };
}

describe("manejarErrores", () => {
  test("un error de negocio sin renglon responde igual que siempre: solo `error`", () => {
    expect(manejar(new ErrorDeNegocio("El producto no existe", 404))).toEqual({
      status: 404,
      cuerpo: { error: "El producto no existe" },
    });
  });

  test("un error de negocio con renglon lo devuelve, incluido el 0", () => {
    const error = Object.assign(new ErrorDeNegocio("Stock insuficiente", 409), {
      renglon: 0,
    });

    expect(manejar(error)).toEqual({
      status: 409,
      cuerpo: { error: "Stock insuficiente", renglon: 0 },
    });
  });

  test("un renglon que no es un entero no se devuelve", () => {
    const error = Object.assign(new ErrorDeNegocio("Dato inválido", 400), {
      renglon: "2",
    });

    expect(manejar(error).cuerpo).toEqual({ error: "Dato inválido" });
  });

  test("un 500 no filtra ni el mensaje ni el renglon", () => {
    const consola = jest.spyOn(console, "error").mockImplementation(() => {});
    const error = Object.assign(new Error("relation \"stock\" does not exist"), {
      renglon: 3,
    });

    try {
      expect(manejar(error)).toEqual({
        status: 500,
        cuerpo: { error: "Error interno del servidor" },
      });
      // Se loguea entero para diagnosticarlo.
      expect(consola).toHaveBeenCalledWith(
        "[POST /api/movimientos/operaciones]",
        error,
      );
    } finally {
      consola.mockRestore();
    }
  });

  test("otro 5xx con su propio status tampoco lleva renglon", () => {
    const error = Object.assign(new ErrorDeNegocio("Push no disponible", 503), {
      renglon: 1,
    });

    expect(manejar(error)).toEqual({
      status: 503,
      cuerpo: { error: "Push no disponible" },
    });
  });

  test("respeta el statusCode de los errores de Express (body mal formado)", () => {
    const error = Object.assign(new SyntaxError("Unexpected token"), {
      statusCode: 400,
    });

    expect(manejar(error)).toEqual({
      status: 400,
      cuerpo: { error: "Unexpected token" },
    });
  });
});
