import { tool } from "ai";
import { z } from "zod";
import { ErrorDeNegocio } from "../lib/errores.js";
import { consultarModelo, hayProveedorConfigurado } from "../lib/llm.js";
import { puede } from "../lib/permissions.js";
import {
  TIPOS_DE_MOVIMIENTO,
  comprasAProveedor,
  datosDeProveedor,
  indicadoresDelNegocio,
  movimientosRecientes,
  productosParaReponer,
  proveedoresDeProducto,
  resumenDeActividad,
  stockDeProducto,
} from "./asistente.consultas.service.js";
import { responderPorReglas } from "./asistente.reglas.service.js";
import { REGLAS_DE_TONO } from "./asistente.tono.js";

/**
 * Asistente Inteligente: consulta en lenguaje natural (HU-26, RF6, RNF2).
 *
 * Orquesta las tres piezas y no hace ninguna de las tres: le da al modelo las
 * consultas de `asistente.consultas.service.js` como herramientas, le pone un
 * limite de tiempo, y si algo falla delega en las reglas de HU-28.
 *
 * El contrato de salida es siempre el mismo, venga de donde venga la respuesta:
 *
 *   { respuesta: string, modo: "ia" | "limitado", herramientasUsadas: string[] }
 *
 * `modo` es lo que el frontend necesita para avisarle al usuario que esta
 * viendo una respuesta limitada, que es un criterio de aceptacion de HU-28.
 * Nunca es opcional: una respuesta sin `modo` obligaria a la pantalla a
 * adivinar, y adivinaria que todo esta bien.
 */

/** Largo maximo de una pregunta. */
const PREGUNTA_MAXIMA = 500;

/**
 * Que es el asistente y que no puede hacer.
 *
 * Las reglas de aca no son decoracion: son lo que separa "el sistema calcula y
 * el modelo redacta" de un chatbot que inventa saldos. Las tres primeras son
 * las que sostienen esa separacion.
 */
const INSTRUCCIONES = `Sos el asistente de un sistema de gestion de stock para comercios chicos.
Te habla la persona que atiende el negocio, que no es tecnica.

Reglas:
- Respondé unicamente con datos que hayas obtenido de las herramientas. Nunca inventes cantidades, nombres de productos ni fechas.
- Si una herramienta no devuelve resultados, decilo con todas las letras ("no encontre ningun producto que se llame asi") en vez de suponer.
- Si la pregunta no se puede contestar con las herramientas que tenes, explicá que eso todavia no lo podes consultar. No pidas disculpas de más.
${REGLAS_DE_TONO}
- Sé breve y directo. Dos o tres oraciones alcanzan.
- Usá listas solo cuando enumeres productos o movimientos.
- No hables de "herramientas", "consultas", "base de datos" ni "sistema": la persona quiere saber de su negocio.
- Las cantidades van con su unidad de medida cuando la tengas.

Todavia no hay precios, costos ni montos cargados en el sistema: si te preguntan cuanto cuesta algo, cuanto se gasto o cuanto se facturo, decí que por ahora no lo podes consultar. Las compras y las ventas se cuentan en unidades.`;

/**
 * Lo que se agrega a las instrucciones cuando quien pregunta no puede ver los
 * indicadores (HU-33). Sin esto, el modelo no tiene la herramienta pero no sabe
 * por que, y contesta "eso todavia no lo puedo consultar", que suena a que la
 * funcion no existe en vez de a que es de otro rol.
 */
const SIN_INDICADORES = `
Los indicadores del negocio (lo mas vendido, lo que no se vende, las compras por proveedor de un periodo) solo los ven el propietario y el gerente. Si te preguntan por eso, explicá con amabilidad que con su usuario no tiene acceso a esa informacion y que la puede consultar el propietario o el gerente del comercio.`;

/** Las instrucciones para un rol: las de siempre, mas lo que ese rol no ve. */
export function instruccionesPara(rol) {
  return puede(rol, { kpi: ["read"] })
    ? INSTRUCCIONES
    : `${INSTRUCCIONES}\n${SIN_INDICADORES}`;
}

/**
 * Las consultas expuestas como herramientas del modelo.
 *
 * Se arman por pedido y no una sola vez en el modulo, porque cada `execute`
 * cierra sobre el `comercioId` de esta sesion. Es la pieza que hace que el
 * multi-tenant no dependa del modelo: el `comercioId` no es un argumento que el
 * LLM pueda elegir ni ver, lo pone el closure. Aunque el usuario escriba el id
 * de otro comercio en la pregunta, no hay por donde entre.
 *
 * Con el rol pasa lo mismo (HU-33): cada herramienta se ofrece solo si el rol
 * de la sesion tiene en la matriz de permisos lo que pide la pantalla
 * equivalente. Lo que el rol no puede ver no esta en la lista, asi que no hay
 * pregunta ni instruccion inyectada que haga que el modelo lo consulte. Un rol
 * desconocido no puede nada (`puede`) y se queda sin las herramientas de
 * gestion.
 */
export function armarHerramientas(comercioId, rol) {
  return {
    ...herramientasDeStock(comercioId),
    ...(puede(rol, { proveedor: ["read"] })
      ? herramientasDeProveedores(comercioId)
      : {}),
    ...(puede(rol, { proveedor: ["read"], movimiento: ["read"] })
      ? herramientasDeCompras(comercioId)
      : {}),
    ...(puede(rol, { kpi: ["read"] })
      ? herramientasDeIndicadores(comercioId)
      : {}),
  };
}

/** Las de HU-26: las tiene todo el que puede consultar al asistente. */
function herramientasDeStock(comercioId) {
  return {
    productosParaReponer: tool({
      description:
        "Lista los productos cuyo stock total esta en el umbral minimo o por debajo. Usala para '¿que tengo que reponer?', '¿que me esta faltando?', '¿que productos estan bajos?'.",
      inputSchema: z.object({
        limite: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Cuantos productos devolver. Por defecto 10."),
      }),
      execute: ({ limite }) => productosParaReponer(comercioId, { limite }),
    }),

    stockDeProducto: tool({
      description:
        "Stock de los productos que coinciden con un nombre o un codigo de barras, discriminado por ubicacion. Usala para '¿cuanto me queda de X?', '¿tengo X?', '¿donde esta X?'.",
      inputSchema: z.object({
        busqueda: z
          .string()
          .min(1)
          .describe(
            "Parte del nombre del producto, o su codigo de barras completo.",
          ),
      }),
      execute: ({ busqueda }) => stockDeProducto(comercioId, { busqueda }),
    }),

    movimientosRecientes: tool({
      description:
        "Ultimos movimientos de stock del comercio. Usala para '¿que vendi esta semana?', '¿hubo mermas?', '¿que entro ayer?'.",
      inputSchema: z.object({
        dias: z
          .number()
          .int()
          .min(1)
          .max(90)
          .optional()
          .describe("Cuantos dias hacia atras mirar. Por defecto 7."),
        tipo: z
          .enum(TIPOS_DE_MOVIMIENTO)
          .optional()
          .describe("Filtra por un tipo de movimiento."),
        limite: z.number().int().min(1).max(50).optional(),
      }),
      execute: ({ dias, tipo, limite }) =>
        movimientosRecientes(comercioId, { dias, tipo, limite }),
    }),

    resumenDeActividad: tool({
      description:
        "Cuantos movimientos y cuantas unidades se movieron, agrupado por tipo. Usala para '¿como viene el dia?', '¿como fue la semana?'.",
      inputSchema: z.object({
        dias: z
          .number()
          .int()
          .min(1)
          .max(90)
          .optional()
          .describe("Ventana en dias. Por defecto 1, que es el dia de hoy."),
      }),
      execute: ({ dias }) => resumenDeActividad(comercioId, { dias }),
    }),
  };
}

/** Proveedores (HU-19, HU-20): `proveedor:read`, como la pantalla. */
function herramientasDeProveedores(comercioId) {
  return {
    datosDeProveedor: tool({
      description:
        "Datos de contacto (persona, telefono, correo, condiciones de pago) y productos de los proveedores que coinciden con un nombre, una persona de contacto o un rubro. Sin busqueda lista los proveedores del comercio. Usala para '¿cual es el telefono de X?', '¿quienes son mis proveedores?', '¿que me trae X?'.",
      inputSchema: z.object({
        busqueda: z
          .string()
          .optional()
          .describe(
            "Parte del nombre del proveedor, de su persona de contacto o de su rubro. Vacio para listarlos a todos.",
          ),
      }),
      execute: ({ busqueda }) => datosDeProveedor(comercioId, { busqueda }),
    }),

    proveedoresDeProducto: tool({
      description:
        "A que proveedores se le compra un producto, con el contacto de cada uno. Usala para '¿a quien le compro X?', '¿quien me vende X?', '¿a quien le pido X?'.",
      inputSchema: z.object({
        busqueda: z
          .string()
          .min(1)
          .describe(
            "Parte del nombre del producto, o su codigo de barras completo.",
          ),
      }),
      execute: ({ busqueda }) =>
        proveedoresDeProducto(comercioId, { busqueda }),
    }),
  };
}

/**
 * Compras a un proveedor (HU-21): `proveedor:read` y `movimiento:read`, que es
 * lo que pide el historial de compras en la API.
 */
function herramientasDeCompras(comercioId) {
  return {
    comprasAProveedor: tool({
      description:
        "Que productos y cuantas unidades se le compraron a un proveedor en los ultimos dias. Usala para '¿que le compre a X este mes?', '¿cuanto le compre a X?'. No tiene montos.",
      inputSchema: z.object({
        busqueda: z
          .string()
          .min(1)
          .describe("Parte del nombre del proveedor."),
        dias: z
          .number()
          .int()
          .min(1)
          .max(90)
          .optional()
          .describe("Cuantos dias hacia atras mirar. Por defecto 30."),
      }),
      execute: ({ busqueda, dias }) =>
        comprasAProveedor(comercioId, { busqueda, dias }),
    }),
  };
}

/** Indicadores (HU-22 a HU-24): `kpi:read`, como el dashboard. */
function herramientasDeIndicadores(comercioId) {
  return {
    indicadoresDelNegocio: tool({
      description:
        "Indicadores del negocio en los ultimos dias: productos mas vendidos (con dias de cobertura del stock), productos con stock que no se vendieron, total de ventas y compras por proveedor. Usala para '¿que es lo que mas vendo?', '¿que no se esta vendiendo?', '¿a quien le compre mas este mes?', '¿como vienen mis indicadores?'.",
      inputSchema: z.object({
        dias: z
          .number()
          .int()
          .min(1)
          .max(90)
          .optional()
          .describe("Ventana en dias. Por defecto 30."),
      }),
      execute: ({ dias }) => indicadoresDelNegocio(comercioId, { dias }),
    }),
  };
}

/**
 * Valida la pregunta antes de gastar un pedido al proveedor.
 *
 * Pura y sin base, como `validarDatosProducto` y `validarDatosMovimiento`, para
 * poder testearla sin levantar nada.
 */
export function validarPregunta(datosCrudos = {}) {
  const { pregunta } = datosCrudos;

  if (typeof pregunta !== "string" || pregunta.trim() === "") {
    throw new ErrorDeNegocio("Escribí una pregunta para el asistente", 400);
  }

  const limpia = pregunta.trim();

  if (limpia.length > PREGUNTA_MAXIMA) {
    throw new ErrorDeNegocio(
      `La pregunta no puede superar los ${PREGUNTA_MAXIMA} caracteres`,
      400,
    );
  }

  return limpia;
}

/**
 * Responde una pregunta en lenguaje natural sobre los datos del comercio.
 *
 * `rol` es el de la sesion (lo pone `requireAuth`) y decide que herramientas
 * se le ofrecen al modelo y que contesta el modo limitado (HU-33). Sin rol
 * (o con uno desconocido) quedan solo las consultas de stock de HU-26.
 *
 * El camino feliz es el modelo con herramientas. Se cae al modo limitado en
 * tres casos, y los tres son esperables en produccion: que no haya key
 * configurada, que el proveedor tarde mas que el timeout, o que devuelva un
 * error. Ninguno de los tres es un 500 — el asistente sigue contestando, que es
 * exactamente lo que pide HU-28.
 *
 * Tambien cae al modo limitado si el modelo contesta vacio. Pasa cuando el
 * pedido se corta por el tope de pasos: se gastaron las llamadas a herramientas
 * y nunca redacto. Sin este chequeo la pantalla mostraria un globo en blanco,
 * que se lee como un bug y no como un modo degradado.
 */
export async function responder(comercioId, datosCrudos = {}, { rol } = {}) {
  const pregunta = validarPregunta(datosCrudos);

  if (!hayProveedorConfigurado()) {
    return await responderEnModoLimitado(comercioId, pregunta, rol);
  }

  try {
    const { texto, herramientasUsadas, uso } = await consultarModelo({
      instrucciones: instruccionesPara(rol),
      pregunta,
      herramientas: armarHerramientas(comercioId, rol),
    });

    // Una linea por consulta con lo que costo. El credito del Gateway es uno
    // solo para los tres integrantes, y sin esto nadie ve cuanto gasta lo que
    // esta probando hasta que se agota para todos.
    console.info(
      `[asistente] ${uso.modelo} | ${uso.entrada} tokens entrada, ` +
        `${uso.salida} salida | ~US$ ${uso.costoUsd.toFixed(5)}`,
    );

    if (!texto || texto.trim() === "") {
      return await responderEnModoLimitado(comercioId, pregunta, rol);
    }

    return { respuesta: texto.trim(), modo: "ia", herramientasUsadas };
  } catch (error) {
    // Se loguea entero y no se propaga: para el usuario esto no es un error,
    // es una respuesta mas pobre. Sin este log, un proveedor caido se ve igual
    // que uno sin configurar y no hay con que diagnosticarlo.
    console.error("[asistente] el proveedor de LLM fallo:", error);

    return await responderEnModoLimitado(comercioId, pregunta, rol);
  }
}

/**
 * La vuelta por las reglas, con el `modo` ya marcado.
 *
 * Existe como funcion aparte para que los tres caminos de arriba no repitan la
 * forma de la respuesta, y para que quede un solo lugar que hable con HU-28.
 */
async function responderEnModoLimitado(comercioId, pregunta, rol) {
  const respuesta = await responderPorReglas(comercioId, pregunta, { rol });

  return { respuesta, modo: "limitado", herramientasUsadas: [] };
}
