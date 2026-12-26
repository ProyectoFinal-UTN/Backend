import { describe, expect, test } from "@jest/globals";
import { ErrorDeNegocio } from "../src/lib/errores.js";
import {
  RENGLONES_MAXIMOS,
  validarDatosOperacion,
} from "../src/services/movimientosOperacion.service.js";

/**
 * Unitario puro de la validacion de HU-34 — no toca la base, igual que
 * tests/movimientos.service.test.js. La transaccion, el todo o nada, el orden
 * de los candados y las alertas estan en tests/movimientosOperacion.test.js.
 */

const PRODUCTO_A = "123e4567-e89b-12d3-a456-426614174000";
const PRODUCTO_B = "223e4567-e89b-12d3-a456-426614174001";
const UBICACION = "323e4567-e89b-12d3-a456-426614174002";
const PROVEEDOR = "423e4567-e89b-12d3-a456-426614174003";

function operacion(overrides = {}) {
  return {
    tipo: "venta",
    renglones: [
      { productoId: PRODUCTO_A, cantidad: 2 },
      { productoId: PRODUCTO_B, cantidad: 5, ubicacionId: UBICACION },
    ],
    ...overrides,
  };
}

/** Corre la validacion y devuelve el error que tira, para mirarle los campos. */
function errorDe(datos) {
  try {
    validarDatosOperacion(datos);
  } catch (error) {
    return error;
  }
  throw new Error("Se esperaba que la validación fallara");
}

describe("validarDatosOperacion — signo según el tipo", () => {
  test("una venta deja todas las cantidades en negativo", () => {
    const datos = validarDatosOperacion(operacion({ tipo: "venta" }));

    expect(datos.renglones.map((r) => r.cantidad)).toEqual([-2, -5]);
  });

  test("una compra deja todas las cantidades en positivo", () => {
    const datos = validarDatosOperacion(operacion({ tipo: "compra" }));

    expect(datos.renglones.map((r) => r.cantidad)).toEqual([2, 5]);
  });

  test("normaliza el tipo con espacios y mayúsculas", () => {
    expect(validarDatosOperacion(operacion({ tipo: "  COMPRA " })).tipo).toBe(
      "compra",
    );
  });
});

describe("validarDatosOperacion — tipo", () => {
  test.each(["ajuste", "merma", "transferencia", "devolucion", "", undefined, 3])(
    "rechaza el tipo %p con 400 y sin renglon",
    (tipo) => {
      const error = errorDe(operacion({ tipo }));

      expect(error).toBeInstanceOf(ErrorDeNegocio);
      expect(error.status).toBe(400);
      expect(error.renglon).toBeUndefined();
    },
  );
});

describe("validarDatosOperacion — proveedor", () => {
  test("en una compra es opcional y queda en null si no viene", () => {
    expect(validarDatosOperacion(operacion({ tipo: "compra" })).proveedorId).toBeNull();
  });

  test("en una compra se acepta y se pasa a minúscula", () => {
    const datos = validarDatosOperacion(
      operacion({ tipo: "compra", proveedorId: PROVEEDOR.toUpperCase() }),
    );

    expect(datos.proveedorId).toBe(PROVEEDOR);
  });

  test("en una venta da 400, sin renglon", () => {
    const error = errorDe(operacion({ tipo: "venta", proveedorId: PROVEEDOR }));

    expect(error.status).toBe(400);
    expect(error.message).toBe("El proveedor solo se indica en una compra");
    expect(error.renglon).toBeUndefined();
  });

  test("un proveedor null en una venta es lo mismo que no mandarlo", () => {
    expect(
      validarDatosOperacion(operacion({ tipo: "venta", proveedorId: null })).proveedorId,
    ).toBeNull();
  });

  test("un proveedor que no es UUID da 400", () => {
    const error = errorDe(operacion({ tipo: "compra", proveedorId: "abc" }));

    expect(error.status).toBe(400);
    expect(error.renglon).toBeUndefined();
  });
});

describe("validarDatosOperacion — la lista de renglones", () => {
  test.each([
    ["ausente", undefined],
    ["vacía", []],
    ["que no es una lista", { productoId: PRODUCTO_A, cantidad: 1 }],
    ["un texto", "renglones"],
  ])("rechaza una lista %s con 400 y sin renglon", (_caso, renglones) => {
    const error = errorDe(operacion({ renglones }));

    expect(error.status).toBe(400);
    expect(error.renglon).toBeUndefined();
  });

  test("el mensaje de la lista vacía se le puede mostrar al usuario tal cual", () => {
    expect(errorDe(operacion({ renglones: [] })).message).toBe(
      "La operación tiene que traer al menos un producto",
    );
  });

  test(`acepta exactamente ${RENGLONES_MAXIMOS} renglones`, () => {
    const renglones = Array.from({ length: RENGLONES_MAXIMOS }, () => ({
      productoId: PRODUCTO_A,
      cantidad: 1,
    }));

    expect(validarDatosOperacion(operacion({ renglones })).renglones).toHaveLength(
      RENGLONES_MAXIMOS,
    );
  });

  test(`rechaza ${RENGLONES_MAXIMOS + 1} renglones con 400`, () => {
    const renglones = Array.from({ length: RENGLONES_MAXIMOS + 1 }, () => ({
      productoId: PRODUCTO_A,
      cantidad: 1,
    }));

    const error = errorDe(operacion({ renglones }));

    expect(error.status).toBe(400);
    expect(error.renglon).toBeUndefined();
  });

  test("un body null no revienta: da el 400 del tipo", () => {
    expect(errorDe(null).status).toBe(400);
  });
});

describe("validarDatosOperacion — cada renglón", () => {
  test.each([
    ["null", null],
    ["un número", 7],
    ["una lista", [PRODUCTO_A, 1]],
  ])("un renglón que es %s da 400 con su posición", (_caso, renglon) => {
    const error = errorDe(
      operacion({ renglones: [{ productoId: PRODUCTO_A, cantidad: 1 }, renglon] }),
    );

    expect(error.status).toBe(400);
    expect(error.renglon).toBe(1);
  });

  test.each([
    ["cero", 0],
    ["negativa", -3],
    ["decimal", 1.5],
    ["en texto", "2"],
    ["booleana", true],
    ["que desborda la columna", 2147483648],
  ])("una cantidad %s da 400 con su posición", (_caso, cantidad) => {
    const error = errorDe(
      operacion({
        renglones: [
          { productoId: PRODUCTO_A, cantidad: 1 },
          { productoId: PRODUCTO_A, cantidad: 1 },
          { productoId: PRODUCTO_B, cantidad },
        ],
      }),
    );

    expect(error.status).toBe(400);
    expect(error.renglon).toBe(2);
  });

  test("un productoId que no es UUID da 400 con su posición", () => {
    const error = errorDe(
      operacion({ renglones: [{ productoId: "no-es-uuid", cantidad: 1 }] }),
    );

    expect(error.status).toBe(400);
    expect(error.renglon).toBe(0);
  });

  test("una ubicación que no es UUID da 404 con su posición, igual que en HU-13", () => {
    const error = errorDe(
      operacion({
        renglones: [
          { productoId: PRODUCTO_A, cantidad: 1 },
          { productoId: PRODUCTO_B, cantidad: 1, ubicacionId: "salon" },
        ],
      }),
    );

    expect(error.status).toBe(404);
    expect(error.renglon).toBe(1);
  });

  test("informa el primer renglón inválido de la lista", () => {
    const error = errorDe(
      operacion({
        renglones: [
          { productoId: PRODUCTO_A, cantidad: 1 },
          { productoId: PRODUCTO_A, cantidad: 0 },
          { productoId: "malo", cantidad: 1 },
        ],
      }),
    );

    expect(error.renglon).toBe(1);
  });
});

describe("validarDatosOperacion — lo que devuelve", () => {
  test("conserva la posición original de cada renglón", () => {
    const datos = validarDatosOperacion(operacion());

    expect(datos.renglones.map((r) => r.indice)).toEqual([0, 1]);
  });

  test("pasa los ids a minúscula", () => {
    const datos = validarDatosOperacion(
      operacion({
        renglones: [
          {
            productoId: PRODUCTO_A.toUpperCase(),
            cantidad: 1,
            ubicacionId: UBICACION.toUpperCase(),
          },
        ],
      }),
    );

    expect(datos.renglones[0].productoId).toBe(PRODUCTO_A);
    expect(datos.renglones[0].ubicacionId).toBe(UBICACION);
  });

  test("la ubicación omitida queda undefined, para resolverla después", () => {
    expect(validarDatosOperacion(operacion()).renglones[0].ubicacionId).toBeUndefined();
  });

  test("ignora lo que no es suyo: comercioId, usuarioId y tipo o proveedor dentro de un renglón", () => {
    const datos = validarDatosOperacion({
      tipo: "venta",
      comercioId: "otro-comercio",
      usuarioId: "otro-usuario",
      renglones: [
        {
          productoId: PRODUCTO_A,
          cantidad: 2,
          tipo: "compra",
          proveedorId: PROVEEDOR,
          motivo: "no aplica",
          comercioId: "otro-comercio",
        },
      ],
    });

    expect(datos).toEqual({
      tipo: "venta",
      proveedorId: null,
      renglones: [
        { indice: 0, productoId: PRODUCTO_A, ubicacionId: undefined, cantidad: -2 },
      ],
    });
  });
});
