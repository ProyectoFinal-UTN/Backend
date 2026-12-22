import { puede } from "../lib/permissions.js";
import {
  comprasAProveedor,
  datosDeProveedor,
  indicadoresDelNegocio,
  movimientosRecientes,
  productosParaReponer,
  proveedoresDeProducto,
  resumenDeActividad,
  stockDeProducto,
} from "./asistente.consultas.service.js";

/**
 * Modo degradado del asistente (HU-28, SCRUM-119) — mitigación del riesgo R2.
 *
 * Es la respuesta cuando el modelo de lenguaje no está disponible: no hay key
 * configurada, el proveedor tardó más que el timeout o devolvió un error.
 * `asistente.service.js` detecta los tres casos y llama acá, y le pone
 * `modo: "limitado"` a lo que se devuelva: el frontend usa ese campo para
 * avisarle a la persona que la respuesta es limitada.
 *
 * En vez del modelo, reglas: se reconoce la intención de la pregunta por
 * palabras clave, se corre la misma consulta SQL que usaría el modelo
 * (`asistente.consultas.service.js`) y se arma la respuesta con plantillas
 * fijas. Es predecible a propósito: la misma pregunta da siempre la misma
 * respuesta, y lo que no se entiende se dice en vez de adivinarlo.
 *
 * Reconoce estas intenciones, en este orden (gana la primera que coincide):
 *
 *   1. sin precios        precios, costos y montos, que todavía no existen
 *   2. indicadores        "¿qué es lo que más vendo?", "¿qué no se vende?" (HU-33)
 *   3. compras proveedor  "¿qué le compré a Distribuidora Sur?" (HU-33)
 *   4. proveedores        "¿a quién le compro la yerba?", "teléfono de X" (HU-33)
 *   5. reponer            "¿qué tengo que reponer?", "¿qué me falta?"
 *   6. resumen            "¿cómo viene el día?", "resumen de la semana"
 *   7. movimientos        "¿qué vendí ayer?", "¿hubo mermas?"
 *   8. stock              "¿cuánta yerba me queda?", "¿tengo coca?"
 *   9. ayuda              todo lo demás: explica qué se puede preguntar
 *
 * El orden importa. "¿Cuánto vendí?" tiene "cuánto" (stock) y "vendí"
 * (movimientos), y es una pregunta sobre ventas: por eso movimientos va antes
 * que stock. Y "¿qué tengo que comprar?" es reponer, mientras que "¿qué
 * compré?" es un movimiento: el infinitivo "comprar" se reconoce en reponer,
 * que va primero, y las formas conjugadas en movimientos.
 *
 * Las de HU-33 van antes que todas porque son más específicas: "¿a quién le
 * tengo que comprar yerba?" tiene el "comprar" de reponer, pero pregunta por
 * un proveedor; y "¿qué es lo que más vendo?" tiene el "vendo" de
 * movimientos, pero pide un indicador. Los precios van primero de todo:
 * "¿cuánto me cobra el proveedor?" nombra a un proveedor, pero lo que pregunta
 * es un precio, y eso no hay con qué contestarlo.
 *
 * Esta función no tira excepciones: es el plan B. Si también fallara, la
 * persona se quedaría sin nada. Ante cualquier error, el texto genérico.
 */

/** Lo que se contesta si las reglas mismas fallan (la base caída, por ejemplo). */
export const MENSAJE_GENERICO =
  "Por ahora no puedo analizar tu pregunta, pero el resto del sistema funciona normalmente. Podés ver el stock en Productos y lo que se movió en Movimientos.";

/**
 * Lo que se contesta a una pregunta sobre precios o montos. Sin esta regla,
 * "¿cuánto me cobra el proveedor?" caería en stock por el "cuánto" y la
 * respuesta sería "no encontré ningún producto que se llame «cobra
 * proveedor»", que confunde más de lo que ayuda.
 */
export const MENSAJE_SIN_PRECIOS =
  "Todavía no hay precios ni montos cargados en el sistema, así que eso no lo puedo calcular. Sí puedo decirte cuántas unidades compraste o vendiste, a quién le comprás cada producto y qué tenés que reponer.";

/**
 * Lo que se contesta cuando el rol no ve los indicadores (HU-33): los mismos
 * que el dashboard, que tampoco ve (`kpi:read`).
 */
export const MENSAJE_SIN_ACCESO_INDICADORES =
  "Los indicadores del negocio (lo más vendido, lo que no se vende y las compras por proveedor) los ven el propietario y el gerente. Con tu usuario no tenés acceso a esa información.";

/**
 * Lo que se contesta cuando el rol no ve los proveedores. Hoy los tres roles
 * los ven, pero la regla consulta la matriz igual que la ruta: si mañana un rol
 * pierde `proveedor:read`, el asistente no queda como la puerta de atrás.
 */
export const MENSAJE_SIN_ACCESO_PROVEEDORES =
  "Con tu usuario no tenés acceso a la información de proveedores.";

/** Lo que se contesta cuando la pregunta no coincide con ninguna regla. */
export const MENSAJE_AYUDA =
  "En este momento solo puedo responder algunas preguntas: qué productos tenés que reponer, cuánto te queda de un producto (por ejemplo: «¿cuánta yerba me queda?»), a quién le comprás un producto (por ejemplo: «¿a quién le compro la yerba?»), tus últimos movimientos o ventas, y cómo viene el día.";

/** Cuántos elementos se listan antes de cortar con "…y N más". */
const MAXIMO_EN_LISTA = 5;

/**
 * Las reglas, sobre el texto ya normalizado (minúsculas, sin tildes, sin
 * signos). Normalizar antes es lo que hace que "¿Qué repongo?", "que repongo"
 * y "QUÉ REPONGO" sean la misma pregunta.
 */
const REGLAS = {
  reponer:
    /\b(repon\w*|falt\w*|agotad\w*|minimo|stock bajo|bajo stock|poco stock|comprar|pedir|se (me )?(acab|termin)\w*)\b/,
  resumen:
    /\b(resumen|como (viene|va|fue|anda|vino|estuvo)|que (paso|hubo|se movio)|actividad|balance)\b/,
  sinPrecios:
    /\b(precio\w*|cobr\w*|cuesta\w*|cuestan|vale|valen|costo\w*|monto\w*|plata|pesos|factur\w*|gast(e|amos|aste|o)|recaud\w*)\b/,
  indicadores:
    /\b(mas vend\w*|menos vend\w*|no se (esta |estan )?vend\w*|no (estoy|estamos) vendiendo|sin ventas?|indicador\w*|kpis?|rotacion|compr\w* mas|mas (le )?compr\w*)\b/,
  comprasProveedor:
    /\b((le|les) compr(e|amos|aste|aron)|compr(e|amos|aste|aron) (a|al)|compras (a|al))\b/,
  proveedores:
    /\b(proveedor\w*|a quien (le |les )?(tengo que |hay que |debo )?(compr\w*|pid\w*|encarg\w*)|quien (me |nos )?(vende|trae|provee|distribuye)|telefono|celular|contacto|correo|mail|whatsapp)\b/,
  stock:
    /\b(cuant\w*|stock|qued\w*|tengo|tenes|hay|existencia\w*|donde)\b/,
};

/**
 * Tipos de movimiento y cómo se los nombra. Las formas de "comprar" son solo
 * las conjugadas en pasado: el infinitivo es una pregunta de reposición.
 */
const TIPOS = [
  { tipo: "venta", patron: /\b(vend\w*|ventas?)\b/ },
  { tipo: "merma", patron: /\b(mermas?|vencid\w*|rot[oa]s?)\b/ },
  { tipo: "ajuste", patron: /\bajust\w*\b/ },
  { tipo: "transferencia", patron: /\btransfer\w*\b/ },
  {
    tipo: "compra",
    patron: /\b(compr(e|o|aste|amos|aron)|compras|entr(o|aron))\b/,
  },
];

/** Una pregunta sobre movimientos sin tipo: "¿qué se movió?", "últimos movimientos". */
const MOVIMIENTOS_SIN_TIPO = /\b(movimientos?|ultim\w*)\b/;

/**
 * Palabras que no son el nombre buscado en una pregunta de proveedores (HU-33):
 * las de stock más las propias de estas preguntas. Lo que queda es el
 * proveedor o el producto: "¿a quién le compro la yerba?" → "yerba",
 * "¿qué le compré a Distribuidora Sur este mes?" → "distribuidora sur".
 */
const RELLENO_DE_PROVEEDORES = new Set([
  "ahi", "algun", "alguno", "aste", "ayer", "celular", "compra", "compramos",
  "compran", "compraron", "compras", "compraste", "comprar", "compre",
  "compro", "contacto", "correo", "datos", "debo", "dias", "distribuye",
  "dame", "decime", "encargo", "este", "hace", "hay", "le", "les", "mail",
  "mes", "nos", "numero", "pasame", "pido", "proveedor", "proveedores",
  "provee", "quien", "quienes", "semana", "su", "sus", "telefono", "trae",
  "ultima", "ultimas", "ultimo", "ultimos", "vende", "whatsapp",
]);

/**
 * Palabras que no son el nombre del producto en una pregunta de stock. Lo que
 * queda después de sacarlas es lo que se busca: "¿cuánta yerba me queda?" →
 * "yerba".
 */
const PALABRAS_DE_RELLENO = new Set([
  "a", "ahora", "al", "aun", "con", "cual", "cuales", "cuanta", "cuantas",
  "cuanto", "cuantos", "de", "del", "disponible", "disponibles", "donde",
  "el", "en", "es", "esta", "estan", "existencia", "existencias", "hay",
  "hoy", "kg", "kilo", "kilos", "la", "las", "litro", "litros", "lo", "los",
  "me", "mi", "mis", "mucho", "muchos", "o", "para", "poco", "pocos", "por",
  "producto", "productos", "que", "queda", "quedan", "quedo", "quedaron",
  "se", "sin", "son", "stock", "te", "tenes", "tengo", "tiene", "tienen",
  "todavia", "un", "una", "unas", "unidad", "unidades", "unos", "y",
]);

/** Minúsculas, sin tildes y sin signos, con los espacios colapsados. */
export function normalizar(texto) {
  return String(texto ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z0-9ñ]+/g, " ")
    .trim();
}

/**
 * La ventana de tiempo que menciona la pregunta, en días, o `porDefecto`.
 *
 * Las consultas miran hacia atrás desde ahora, así que "hoy" son las últimas
 * 24 horas, no desde la medianoche. Las respuestas lo dicen así.
 */
function diasMencionados(texto, porDefecto) {
  const explicito = texto.match(/\b(\d{1,2}) dias?\b/);
  if (explicito) return Math.min(Math.max(Number(explicito[1]), 1), 90);
  if (/\bhoy\b/.test(texto)) return 1;
  if (/\bayer\b/.test(texto)) return 2;
  if (/\bsemana\b/.test(texto)) return 7;
  if (/\bmes\b/.test(texto)) return 30;
  return porDefecto;
}

/** Lo que se busca en una pregunta de stock, sin las palabras de relleno. */
function terminoBuscado(texto) {
  return texto
    .split(" ")
    .filter((palabra) => palabra && !PALABRAS_DE_RELLENO.has(palabra))
    .join(" ");
}

/**
 * Lo que se busca en una pregunta de proveedores: sin relleno y sin la ventana
 * de tiempo ("los últimos 15 días"). Los demás números se quedan, porque son
 * parte de nombres como "Coca-Cola 500ml".
 */
function terminoDeProveedor(texto) {
  return texto
    .replace(/\b\d{1,2} dias?\b/g, " ")
    .split(" ")
    .filter(
      (palabra) =>
        palabra &&
        !PALABRAS_DE_RELLENO.has(palabra) &&
        !RELLENO_DE_PROVEEDORES.has(palabra),
    )
    .join(" ");
}

/**
 * Qué indicador se pidió: "sinVentas", "compras", "masVendidos", o "todos"
 * cuando la pregunta es general ("¿cómo vienen mis indicadores?").
 */
function focoDeIndicadores(texto) {
  if (/\b(no se|sin ventas?|no (estoy|estamos)|menos vend\w*)\b/.test(texto)) {
    return "sinVentas";
  }
  if (/\bcompr\w*\b/.test(texto)) return "compras";
  if (/\bmas vend\w*\b/.test(texto)) return "masVendidos";
  return "todos";
}

/**
 * Qué se está preguntando. Pura: no toca la base, así se puede testear sola.
 *
 * Devuelve `{ intencion, ...parametros }`:
 *   { intencion: "sinPrecios" }
 *   { intencion: "indicadores", dias, foco }   (foco: ver focoDeIndicadores)
 *   { intencion: "comprasProveedor", busqueda, dias }
 *   { intencion: "proveedores", busqueda }     (busqueda puede ser "")
 *   { intencion: "reponer" }
 *   { intencion: "resumen", dias }
 *   { intencion: "movimientos", dias, tipo }   (tipo puede ser undefined)
 *   { intencion: "stock", busqueda }           (busqueda puede ser "")
 *   { intencion: "ayuda" }
 */
export function detectarIntencion(pregunta) {
  const texto = normalizar(pregunta);

  // Primero de todo: "¿a qué precio vendo la yerba?" tiene "vendo" y "¿cuánto
  // me cobra el proveedor?" tiene "proveedor", pero las dos preguntan por un
  // precio, que es justo lo que todavía no hay.
  if (REGLAS.sinPrecios.test(texto)) {
    return { intencion: "sinPrecios" };
  }

  if (REGLAS.indicadores.test(texto)) {
    return {
      intencion: "indicadores",
      dias: diasMencionados(texto, 30),
      foco: focoDeIndicadores(texto),
    };
  }

  if (REGLAS.comprasProveedor.test(texto)) {
    return {
      intencion: "comprasProveedor",
      busqueda: terminoDeProveedor(texto),
      dias: diasMencionados(texto, 30),
    };
  }

  if (REGLAS.proveedores.test(texto)) {
    return { intencion: "proveedores", busqueda: terminoDeProveedor(texto) };
  }

  if (REGLAS.reponer.test(texto)) {
    return { intencion: "reponer" };
  }

  if (REGLAS.resumen.test(texto)) {
    return { intencion: "resumen", dias: diasMencionados(texto, 1) };
  }

  const tipo = TIPOS.find(({ patron }) => patron.test(texto))?.tipo;

  if (tipo || MOVIMIENTOS_SIN_TIPO.test(texto)) {
    return { intencion: "movimientos", dias: diasMencionados(texto, 7), tipo };
  }

  if (REGLAS.stock.test(texto)) {
    return { intencion: "stock", busqueda: terminoBuscado(texto) };
  }

  return { intencion: "ayuda" };
}

/* ---------------------------------------------------------------------------
 * Formato de las respuestas
 * ------------------------------------------------------------------------- */

/*
 * Los cuatro helpers de redaccion que siguen se exportan porque HU-27
 * (recomendaciones proactivas) arma su texto con las mismas plantillas: el
 * objetivo de "comprensible para un usuario sin formacion tecnica" es el mismo
 * en las dos HU, y duplicar `fechaCorta` —que tiene adentro el laburo de no
 * depender de la version de ICU— seria pedir que las dos se desincronicen.
 * Siguen siendo de uso interno del modulo del asistente.
 */

/** "1 unidad", "3 unidades", "2 kg". */
export function conUnidad(cantidad, unidadMedida) {
  if (!unidadMedida || unidadMedida === "unidad") {
    return `${cantidad} ${cantidad === 1 ? "unidad" : "unidades"}`;
  }

  return `${cantidad} ${unidadMedida}`;
}

/** "queda 1 unidad", "quedan 3 unidades", "quedan 0 unidades". */
export function queda(cantidad, unidadMedida) {
  return `${cantidad === 1 ? "queda" : "quedan"} ${conUnidad(cantidad, unidadMedida)}`;
}

export function periodo(dias) {
  return dias === 1 ? "las últimas 24 horas" : `los últimos ${dias} días`;
}

const PLURAL_DE_TIPO = {
  venta: "ventas",
  compra: "compras",
  merma: "mermas",
  ajuste: "ajustes",
  transferencia: "transferencias",
};

const FEMENINOS = new Set(["venta", "compra", "merma", "transferencia"]);

function listar(lineas, cierre) {
  const visibles = lineas.slice(0, MAXIMO_EN_LISTA);
  const resto = lineas.length - visibles.length;

  return [
    ...visibles.map((linea) => `• ${linea}`),
    ...(resto > 0 ? [`…y ${resto} más.${cierre ? ` ${cierre}` : ""}`] : []),
  ].join("\n");
}

/**
 * "06/10", en horario de Argentina.
 *
 * Se arma a mano a partir de las partes y no con `toLocaleDateString`: la
 * versión de ICU que trae Node cambia según la instalación, y la de Windows
 * ignora `2-digit` para `es-AR` ("6/10") mientras otras lo respetan. El
 * backend corre en Windows en desarrollo y en Linux en Docker y en Render: la
 * misma respuesta no puede depender de dónde corrió.
 */
export function fechaCorta(fecha) {
  const partes = new Intl.DateTimeFormat("en-US", {
    day: "numeric",
    month: "numeric",
    timeZone: "America/Argentina/Buenos_Aires",
  }).formatToParts(new Date(fecha));

  const valor = (tipo) =>
    partes.find((parte) => parte.type === tipo).value.padStart(2, "0");

  return `${valor("day")}/${valor("month")}`;
}

/* ---------------------------------------------------------------------------
 * Respuesta por intención
 * ------------------------------------------------------------------------- */

async function responderReponer(comercioId) {
  const productos = await productosParaReponer(comercioId, { limite: 50 });

  if (productos.length === 0) {
    return "No tenés productos por debajo del stock mínimo.";
  }

  const titulo =
    productos.length === 1
      ? "Tenés 1 producto para reponer:"
      : `Tenés ${productos.length} productos para reponer:`;

  const lineas = productos.map(
    (p) =>
      `${p.nombre}: ${queda(p.enStock, p.unidadMedida)}, el mínimo es ${p.umbralMinimo}`,
  );

  return `${titulo}\n${listar(lineas, "Los ves todos en Productos.")}`;
}

async function responderResumen(comercioId, { dias }) {
  const { porTipo } = await resumenDeActividad(comercioId, { dias });

  if (porTipo.length === 0) {
    return `No hubo movimientos en ${periodo(dias)}.`;
  }

  const total = porTipo.reduce((suma, fila) => suma + fila.movimientos, 0);
  const lineas = porTipo.map(
    (fila) =>
      `${fila.movimientos} ${fila.movimientos === 1 ? fila.tipo : PLURAL_DE_TIPO[fila.tipo] ?? fila.tipo}`,
  );

  return `En ${periodo(dias)} hubo ${total} ${total === 1 ? "movimiento" : "movimientos"}:\n${listar(lineas, "")}`;
}

async function responderMovimientos(comercioId, { dias, tipo }) {
  const { movimientos } = await movimientosRecientes(comercioId, {
    dias,
    tipo,
    limite: 50,
  });

  const nombre = tipo ? PLURAL_DE_TIPO[tipo] : "movimientos";
  // "Últimas ventas" pero "últimos ajustes": el título concuerda con el tipo.
  const ultimos = FEMENINOS.has(tipo) ? "Últimas" : "Últimos";

  if (movimientos.length === 0) {
    return `No hubo ${nombre} en ${periodo(dias)}.`;
  }

  const lineas = movimientos.map(
    (m) =>
      `${fechaCorta(m.fecha)}: ${m.tipo} de ${conUnidad(Math.abs(m.cantidad), m.unidadMedida)} de ${m.producto}`,
  );

  return `${ultimos} ${nombre} (${periodo(dias)}):\n${listar(lineas, "Los ves todos en Movimientos.")}`;
}

/**
 * Variantes a probar, de la más fiel a la más laxa: la frase entera, sin el
 * plural, y la primera palabra sola. "Cocas" no encuentra "Coca-Cola", pero
 * "coca" sí; y "coca cola" tampoco, por el guion, pero "coca" otra vez sí.
 */
function variantesDeBusqueda(busqueda) {
  const sinPlural = busqueda.replace(/(es|s)$/, "");
  const primera = busqueda.split(" ")[0].replace(/(es|s)$/, "");
  return [...new Set([busqueda, sinPlural, primera])].filter(
    (variante) => variante.length >= 2,
  );
}

async function responderStock(comercioId, { busqueda }) {
  if (!busqueda) {
    return "¿De qué producto? Podés preguntarme por su nombre, por ejemplo: «¿cuánta yerba me queda?».";
  }

  let encontrados = [];
  for (const variante of variantesDeBusqueda(busqueda)) {
    encontrados = await stockDeProducto(comercioId, { busqueda: variante });
    if (encontrados.length > 0) break;
  }

  if (encontrados.length === 0) {
    return `No encontré ningún producto que se llame «${busqueda}».`;
  }

  if (encontrados.length > 1) {
    const lineas = encontrados.map(
      (p) => `${p.nombre}: ${conUnidad(p.enStock, p.unidadMedida)}`,
    );
    return `Encontré ${encontrados.length} productos:\n${listar(lineas, "")}`;
  }

  const [p] = encontrados;
  let texto = `De ${p.nombre} te ${queda(p.enStock, p.unidadMedida)}`;

  if (p.porUbicacion.length > 1) {
    const detalle = p.porUbicacion
      .map(({ ubicacion, cantidad }) => `${ubicacion}: ${cantidad}`)
      .join(", ");
    texto += ` (${detalle})`;
  }

  texto += ".";

  if (p.porDebajoDelUmbral) {
    texto += ` Está en el mínimo o por debajo (el mínimo es ${p.umbralMinimo}).`;
  }

  return texto;
}

/* ---------------------------------------------------------------------------
 * Proveedores, compras e indicadores (HU-33)
 * ------------------------------------------------------------------------- */

/** "contacto Juan, tel. 11 4444-5555, ventas@sur.com", o que no hay datos. */
function contactoCorto(p) {
  const partes = [
    p.contacto && `contacto ${p.contacto}`,
    p.telefono && `tel. ${p.telefono}`,
    p.correo,
  ].filter(Boolean);

  return partes.length > 0 ? partes.join(", ") : "sin datos de contacto cargados";
}

/** "Yerba", "Yerba y Azúcar", "Yerba, Azúcar y 3 más". */
function enumerar(nombres, total = nombres.length) {
  const visibles = nombres.slice(0, 3);
  const resto = total - visibles.length;

  if (resto > 0) return `${visibles.join(", ")} y ${resto} más`;
  if (visibles.length <= 1) return visibles.join("");
  return `${visibles.slice(0, -1).join(", ")} y ${visibles.at(-1)}`;
}

function describirProveedor(p) {
  let texto = `${p.nombre}: ${contactoCorto(p)}.`;

  if (p.condicionesPago) texto += ` Condiciones de pago: ${p.condicionesPago}.`;
  if (p.totalProductos > 0) {
    texto += ` Te provee ${enumerar(p.productos, p.totalProductos)}.`;
  }

  return texto;
}

function describirProveedoresDeProductos(productos) {
  if (productos.length === 1) {
    const [p] = productos;

    if (p.proveedores.length === 0) {
      return `${p.nombre} no tiene proveedores asociados. Los podés asociar desde el producto, en Productos.`;
    }

    if (p.proveedores.length === 1) {
      const [prov] = p.proveedores;
      return `El proveedor de ${p.nombre} es ${prov.nombre} (${contactoCorto(prov)}).`;
    }

    const lineas = p.proveedores.map(
      (prov) => `${prov.nombre}: ${contactoCorto(prov)}`,
    );
    return `${p.nombre} tiene ${p.proveedores.length} proveedores:\n${listar(lineas, "")}`;
  }

  const lineas = productos.map((p) =>
    p.proveedores.length === 0
      ? `${p.nombre}: sin proveedor asociado`
      : `${p.nombre}: ${enumerar(p.proveedores.map((prov) => prov.nombre))}`,
  );
  return `Encontré ${productos.length} productos:\n${listar(lineas, "")}`;
}

/**
 * "¿A quién le compro la yerba?" y "¿el teléfono de Distribuidora Sur?" se
 * contestan con la misma regla: se busca primero un proveedor con ese nombre
 * y, si no hay, un producto. Desde el texto no se distingue si "sur" es un
 * proveedor o un producto, y probar los dos es más barato que adivinar.
 */
async function responderProveedores(comercioId, { busqueda }) {
  if (!busqueda) {
    const proveedores = await datosDeProveedor(comercioId, {});

    if (proveedores.length === 0) {
      return "Todavía no tenés proveedores cargados. Los podés agregar en Proveedores.";
    }

    const lineas = proveedores.map((p) => `${p.nombre}: ${contactoCorto(p)}`);
    const titulo =
      proveedores.length === 1
        ? "Tenés 1 proveedor:"
        : `Tus proveedores (${proveedores.length}):`;
    return `${titulo}\n${listar(lineas, "Los ves todos en Proveedores.")}`;
  }

  for (const variante of variantesDeBusqueda(busqueda)) {
    const proveedores = await datosDeProveedor(comercioId, {
      busqueda: variante,
    });

    if (proveedores.length === 1) return describirProveedor(proveedores[0]);
    if (proveedores.length > 1) {
      const lineas = proveedores.map((p) => `${p.nombre}: ${contactoCorto(p)}`);
      return `Encontré ${proveedores.length} proveedores:\n${listar(lineas, "")}`;
    }

    const productos = await proveedoresDeProducto(comercioId, {
      busqueda: variante,
    });

    if (productos.length > 0) return describirProveedoresDeProductos(productos);
  }

  return `No encontré ningún proveedor ni producto que se llame «${busqueda}».`;
}

async function responderComprasProveedor(comercioId, { busqueda, dias }) {
  if (!busqueda) {
    return "¿A qué proveedor? Podés preguntarme, por ejemplo: «¿qué le compré a Distribuidora Sur este mes?».";
  }

  let resultado = { proveedores: [] };
  for (const variante of variantesDeBusqueda(busqueda)) {
    resultado = await comprasAProveedor(comercioId, {
      busqueda: variante,
      dias,
    });
    if (resultado.proveedores.length > 0) break;
  }

  if (resultado.proveedores.length === 0) {
    return `No encontré ningún proveedor que se llame «${busqueda}».`;
  }

  const ventana = periodo(resultado.dias ?? dias);

  if (resultado.proveedores.length > 1) {
    const lineas = resultado.proveedores.map(
      (p) =>
        `${p.nombre}: ${p.compras} ${p.compras === 1 ? "compra" : "compras"}, ${conUnidad(p.unidades)}`,
    );
    return `Encontré ${resultado.proveedores.length} proveedores. Compras de ${ventana}:\n${listar(lineas, "")}`;
  }

  const [p] = resultado.proveedores;

  if (p.compras === 0) {
    return `No le compraste nada a ${p.nombre} en ${ventana}.`;
  }

  const lineas = p.productos.map(
    (fila) =>
      `${fila.producto}: ${conUnidad(fila.unidades, fila.unidadMedida)} (${fila.compras} ${fila.compras === 1 ? "compra" : "compras"})`,
  );
  const veces = p.compras === 1 ? "1 compra" : `${p.compras} compras`;

  return `A ${p.nombre} le hiciste ${veces} en ${ventana}:\n${listar(lineas, "El detalle está en el historial del proveedor.")}`;
}

function textoMasVendidos(indicadores, ventana) {
  if (indicadores.masVendidos.length === 0) {
    return `No hubo ventas en ${ventana}.`;
  }

  const lineas = indicadores.masVendidos.map((mv) => {
    let linea = `${mv.producto}: ${conUnidad(mv.unidadesVendidas, mv.unidadMedida)} en ${mv.ventas} ${mv.ventas === 1 ? "venta" : "ventas"}`;
    if (mv.diasDeCobertura !== null && mv.diasDeCobertura !== undefined) {
      linea += `; con el stock actual te alcanza para unos ${mv.diasDeCobertura} días`;
    }
    return linea;
  });

  return `Lo más vendido en ${ventana}:\n${listar(lineas, "")}`;
}

function textoSinVentas(indicadores, ventana) {
  const { cantidad, productos } = indicadores.conStockYSinVentas;

  if (cantidad === 0) {
    return `Todos tus productos con stock tuvieron ventas en ${ventana}.`;
  }

  const lineas = productos.map(
    (p) => `${p.producto} (${conUnidad(p.enStock, p.unidadMedida)} en stock)`,
  );
  const titulo =
    cantidad === 1
      ? `Tenés 1 producto con stock que no se vendió en ${ventana}:`
      : `Tenés ${cantidad} productos con stock que no se vendieron en ${ventana}:`;

  return `${titulo}\n${listar(lineas, "")}`;
}

function textoCompras(indicadores, ventana) {
  const compras = indicadores.comprasPorProveedor;

  if (compras.compras === 0) {
    return `No hubo compras en ${ventana}.`;
  }

  const lineas = compras.proveedores.map(
    (fila) =>
      `${fila.proveedor}: ${fila.compras} ${fila.compras === 1 ? "compra" : "compras"}, ${conUnidad(fila.unidades)}`,
  );
  if (compras.sinProveedor) {
    lineas.push(
      `Sin proveedor: ${compras.sinProveedor.compras} ${compras.sinProveedor.compras === 1 ? "compra" : "compras"}, ${conUnidad(compras.sinProveedor.unidades)}`,
    );
  }

  return `En ${ventana} hiciste ${compras.compras} ${compras.compras === 1 ? "compra" : "compras"} (${conUnidad(compras.unidades)}). Por proveedor:\n${listar(lineas, "")}`;
}

/**
 * Los indicadores del dashboard en texto (HU-33). Solo para los roles que ven
 * el dashboard: la regla consulta la misma matriz que la ruta de los KPIs.
 */
async function responderIndicadores(comercioId, { dias, foco }, rol) {
  if (!puede(rol, { kpi: ["read"] })) {
    return MENSAJE_SIN_ACCESO_INDICADORES;
  }

  const indicadores = await indicadoresDelNegocio(comercioId, { dias });
  const ventana = periodo(indicadores.dias ?? dias);

  switch (foco) {
    case "masVendidos":
      return textoMasVendidos(indicadores, ventana);
    case "sinVentas":
      return textoSinVentas(indicadores, ventana);
    case "compras":
      return textoCompras(indicadores, ventana);
    default: {
      const { ventas, unidadesVendidas } = indicadores.ventas;
      const top = indicadores.masVendidos.map((mv) => mv.producto);
      const partes = [
        `En ${ventana} hubo ${ventas} ${ventas === 1 ? "venta" : "ventas"} (${conUnidad(unidadesVendidas)}).`,
        top.length > 0 && `Lo más vendido: ${enumerar(top)}.`,
        `Productos con stock sin ventas: ${indicadores.conStockYSinVentas.cantidad}.`,
        `Compras: ${indicadores.comprasPorProveedor.compras}.`,
        "El detalle lo ves en el Inicio.",
      ].filter(Boolean);
      return partes.join(" ");
    }
  }
}

/**
 * Responde una pregunta por reglas. Firma fija:
 * `(comercioId, pregunta, { rol }) -> Promise<string>`, y nunca tira.
 *
 * El rol es el de la sesión y decide si se contestan proveedores, compras e
 * indicadores (HU-33), con la misma matriz que las rutas: sin rol, o con uno
 * desconocido, no se muestran.
 */
export async function responderPorReglas(comercioId, pregunta, { rol } = {}) {
  try {
    const { intencion, ...parametros } = detectarIntencion(pregunta);

    switch (intencion) {
      case "sinPrecios":
        return MENSAJE_SIN_PRECIOS;
      case "indicadores":
        return await responderIndicadores(comercioId, parametros, rol);
      case "comprasProveedor":
        if (!puede(rol, { proveedor: ["read"], movimiento: ["read"] })) {
          return MENSAJE_SIN_ACCESO_PROVEEDORES;
        }
        return await responderComprasProveedor(comercioId, parametros);
      case "proveedores":
        if (!puede(rol, { proveedor: ["read"] })) {
          return MENSAJE_SIN_ACCESO_PROVEEDORES;
        }
        return await responderProveedores(comercioId, parametros);
      case "reponer":
        return await responderReponer(comercioId);
      case "resumen":
        return await responderResumen(comercioId, parametros);
      case "movimientos":
        return await responderMovimientos(comercioId, parametros);
      case "stock":
        return await responderStock(comercioId, parametros);
      default:
        return MENSAJE_AYUDA;
    }
  } catch (error) {
    // Se loguea entero: sin esto, una base caída en modo degradado se vería
    // igual que una pregunta que no se entendió, y no habría con qué
    // diagnosticarlo.
    console.error("[asistente] las reglas del modo limitado fallaron:", error);
    return MENSAJE_GENERICO;
  }
}
