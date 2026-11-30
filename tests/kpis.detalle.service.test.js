import { describe, expect, test } from "@jest/globals";
import {
  ESTADOS_DE_STOCK,
  INDICADORES,
  validarFiltrosDetalle,
} from "../src/services/kpisDetalle.service.js";
import {
  LIMITE_HISTORIAL_MAXIMO,
  LIMITE_HISTORIAL_POR_DEFECTO,
} from "../src/services/movimientos.service.js";

/**
 * Unitarios de la validacion del detalle de un KPI (HU-24).
 *
 * `validarFiltrosDetalle` es pura y no toca la base, igual que
 * `validarFiltrosCompras` (HU-21) y `validarParametrosKpis` (HU-23), asi que
 * los bordes de los enums y de la paginacion se prueban sin fixture.
 *
 * Archivo propio y no dentro de tests/kpis.service.test.js, que es de HU-23.
 */

const UUID = "123e4567-e89b-12d3-a456-426614174000";

describe("el indicador", () => {
  test.each(INDICADORES)("%s es valido", (indicador) => {
    expect(validarFiltrosDetalle(indicador, {}).indicador).toBe(indicador);
  });

  test("son exactamente los tres bloques del panel", () => {
    expect(INDICADORES).toEqual(["stock", "rotacion", "comprasPorProveedor"]);
  });

  test.each([
    ["uno que no existe", "ventas"],
    ["con tilde", "rotación"],
    ["con mayuscula", "Rotacion"],
    ["en kebab-case", "compras-por-proveedor"],
    ["vacio", ""],
    ["undefined", undefined],
  ])("%s es 400 y no 404", (_caso, indicador) => {
    // 400 porque es un enum cerrado, no el id de un recurso que pueda existir
    // o no: no hay nada que "no encontrar".
    expect(() => validarFiltrosDetalle(indicador, {})).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });

  test("el mensaje nombra los tres indicadores validos", () => {
    expect(() => validarFiltrosDetalle("ventas", {})).toThrow(
      'El indicador no existe: los indicadores son "stock", "rotacion", "comprasPorProveedor"',
    );
  });

  test("el mensaje no refleja el valor recibido", () => {
    // El repo cita el NOMBRE del parametro, no su contenido. Ademas evita
    // devolver texto arbitrario del cliente.
    let mensaje;
    try {
      validarFiltrosDetalle("<script>", {});
    } catch (error) {
      mensaje = error.message;
    }

    expect(mensaje).not.toContain("<script>");
  });
});

describe("la paginacion reusa las reglas de HU-21", () => {
  test("los defaults", () => {
    expect(validarFiltrosDetalle("rotacion", {})).toEqual({
      indicador: "rotacion",
      pagina: 1,
      limite: LIMITE_HISTORIAL_POR_DEFECTO,
    });
  });

  test("el limite en el tope se respeta", () => {
    const filtros = validarFiltrosDetalle("rotacion", {
      limite: String(LIMITE_HISTORIAL_MAXIMO),
    });

    expect(filtros.limite).toBe(LIMITE_HISTORIAL_MAXIMO);
  });

  test("pasado del tope se recorta, no se rechaza", () => {
    const filtros = validarFiltrosDetalle("rotacion", {
      limite: String(LIMITE_HISTORIAL_MAXIMO + 500),
    });

    expect(filtros.limite).toBe(LIMITE_HISTORIAL_MAXIMO);
  });

  test.each(["0", "-1", "abc", "1e3", " 5 ", "0x10", "2.5"])(
    "un limite %s es 400",
    (limite) => {
      expect(() => validarFiltrosDetalle("rotacion", { limite })).toThrow(
        expect.objectContaining({ status: 400 }),
      );
    },
  );

  test.each(["0", "-1", "abc", "1e3"])("una pagina %s es 400", (pagina) => {
    expect(() => validarFiltrosDetalle("rotacion", { pagina })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
  });
});

describe("los filtros de stock", () => {
  test.each(ESTADOS_DE_STOCK)("estado=%s es valido", (estado) => {
    expect(validarFiltrosDetalle("stock", { estado }).estado).toBe(estado);
  });

  test("son los tres cubos excluyentes del panel", () => {
    expect(ESTADOS_DE_STOCK).toEqual(["sinStock", "bajoUmbral", "normal"]);
  });

  test("un estado que no es un cubo es 400", () => {
    // `sinVentas` NO es un estado: es ortogonal a los cubos, porque un
    // producto puede ser `normal` y ademas no haber vendido nada.
    expect(() =>
      validarFiltrosDetalle("stock", { estado: "sinVentas" }),
    ).toThrow(expect.objectContaining({ status: 400 }));
  });

  test("sin estado queda undefined, no un default", () => {
    expect(validarFiltrosDetalle("stock", {}).estado).toBeUndefined();
  });

  test("sinVentas solo acepta true", () => {
    expect(validarFiltrosDetalle("stock", { sinVentas: "true" }).sinVentas).toBe(
      true,
    );
    expect(validarFiltrosDetalle("stock", {}).sinVentas).toBe(false);

    for (const valor of ["false", "1", "si", "TRUE"]) {
      expect(() =>
        validarFiltrosDetalle("stock", { sinVentas: valor }),
      ).toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  test("estado y sinVentas se pueden combinar", () => {
    // Son ejes distintos: "que no esta rotando de lo que todavia tengo stock"
    // es una pregunta legitima.
    const filtros = validarFiltrosDetalle("stock", {
      estado: "normal",
      sinVentas: "true",
    });

    expect(filtros.estado).toBe("normal");
    expect(filtros.sinVentas).toBe(true);
  });

  test("ubicacionId tiene que ser UUID", () => {
    expect(
      validarFiltrosDetalle("stock", { ubicacionId: UUID }).ubicacionId,
    ).toBe(UUID);

    expect(() =>
      validarFiltrosDetalle("stock", { ubicacionId: "no-es-uuid" }),
    ).toThrow('El parámetro "ubicacionId" no es válido');
  });

  test.each(["estado", "sinVentas", "ubicacionId"])(
    "%s en un indicador que no es stock es 400",
    (nombre) => {
      const valores = {
        estado: "sinStock",
        sinVentas: "true",
        ubicacionId: UUID,
      };

      for (const indicador of ["rotacion", "comprasPorProveedor"]) {
        expect(() =>
          validarFiltrosDetalle(indicador, { [nombre]: valores[nombre] }),
        ).toThrow(`El parámetro "${nombre}" solo aplica al detalle de "stock"`);
      }
    },
  );

  test("un filtro de stock vacio no molesta en otro indicador", () => {
    // Una query string con `?estado=` es lo que manda un formulario con el
    // campo sin elegir: no es un filtro, es la ausencia de uno.
    expect(() =>
      validarFiltrosDetalle("rotacion", { estado: "", ubicacionId: "" }),
    ).not.toThrow();
  });
});

describe("no inventa una segunda validacion de periodo", () => {
  test("no devuelve campos de fecha: eso es de validarParametrosKpis", () => {
    const filtros = validarFiltrosDetalle("rotacion", {
      dias: "500",
      desde: "cualquier cosa",
      hasta: "cualquier otra",
    });

    // Ni `dias`, ni `desde`, ni `hasta`: el periodo lo resuelve el punto de
    // extension de HU-23, y duplicar la validacion aca permitiria que el
    // detalle aceptara un recorte distinto al del panel.
    expect(Object.keys(filtros).sort()).toEqual([
      "indicador",
      "limite",
      "pagina",
    ]);
  });

  test("devuelve solo campos conocidos: un comercioId de la URL se pierde", () => {
    const filtros = validarFiltrosDetalle("stock", {
      comercioId: UUID,
      tipo: "venta",
    });

    expect(filtros.comercioId).toBeUndefined();
    expect(filtros.tipo).toBeUndefined();
  });
});
