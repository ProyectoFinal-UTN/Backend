import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  lte,
  max,
  or,
  sql,
} from "drizzle-orm";
import { db } from "../db/client.js";
import {
  movimiento,
  producto,
  productoProveedor,
  proveedor,
  stock,
  ubicacion,
} from "../db/schema.js";
import { obtenerKpis } from "./kpis.service.js";

/**
 * Consultas que el Asistente Inteligente puede correr sobre los datos del
 * comercio (E5).
 *
 * Son deterministas y salen de SQL: el modelo de lenguaje elige cual llamar y
 * con que argumentos, pero los numeros los calcula Postgres. Esa es la decision
 * de fondo de la epica — el LLM traduce lenguaje natural a llamadas, no inventa
 * saldos. Si alguna de estas funciones devolviera algo mal, la respuesta del
 * asistente estaria mal; que el LLM se equivoque solo puede hacer que elija la
 * consulta que no era.
 *
 * Igual que el resto de los services, todas reciben `comercioId` primero y lo
 * usan en el WHERE. Ese valor sale de la sesion (lo pone `requireAuth`) y nunca
 * de lo que haya dicho el usuario ni de lo que devuelva el modelo: aunque
 * alguien escriba "mostrame el stock del comercio de al lado", el filtro de
 * tenant no se mueve.
 *
 * Viven en su propio archivo, y no adentro de `asistente.service.js`, porque
 * HU-27 (recomendaciones proactivas) y HU-28 (modo degradado por reglas) las
 * necesitan sin pasar por el LLM.
 */

/**
 * Techo de filas que puede devolver cualquiera de estas consultas.
 *
 * Doble motivo. Uno de producto: la respuesta del asistente se lee en un chat,
 * y una lista de cien productos ahi no le sirve a nadie. Y otro de RNF2: todo
 * lo que devuelven estas funciones vuelve al modelo como contexto, y cuantos
 * mas tokens entran, mas tarda la respuesta. El limite de 5 segundos se cuida
 * tambien desde aca, no solo con el timeout.
 */
const LIMITE_MAXIMO = 50;
const LIMITE_POR_DEFECTO = 10;

/** Ventana por defecto y maxima, en dias, de las consultas sobre el libro. */
const DIAS_POR_DEFECTO = 7;
const DIAS_MAXIMOS = 90;

/**
 * Techo de productos que mira el analisis de rotacion (HU-27).
 *
 * Mas alto que `LIMITE_MAXIMO` porque esto no es una lista que se le muestre a
 * nadie: es el universo de candidatos que despues se filtra por "no tuvo
 * ventas" y se recorta. Igual tiene techo, y con `ORDER BY` determinista, para
 * que un catalogo grande no traiga la tabla entera a memoria.
 */
const CANDIDATOS_MAXIMOS = 200;

/**
 * Tipos que acepta el filtro del libro, tomados del enum de la base.
 *
 * Incluye `transferencia`, que HU-13 rechaza al registrar pero que si existe en
 * el libro: las crea HU-12 de a pares. Preguntar por ellas es legitimo.
 */
export const TIPOS_DE_MOVIMIENTO = [
  "compra",
  "venta",
  "merma",
  "ajuste",
  "transferencia",
];

function acotar(valor, porDefecto, maximo) {
  const numero = Number(valor);

  if (!Number.isInteger(numero) || numero < 1) {
    return porDefecto;
  }

  return Math.min(numero, maximo);
}

/**
 * Saldo total de un producto, sumando todas sus ubicaciones.
 *
 * Se arma una vez y se reusa en las tres consultas para no repetir la misma
 * expresion escrita distinto en cada una. `coalesce` es necesario por el LEFT
 * JOIN: un producto recien dado de alta, sin ninguna fila en STOCK, tiene que
 * figurar con 0 y no con `null`.
 */
const TOTAL_EN_STOCK = sql`coalesce(sum(${stock.cantidad}), 0)`;

/**
 * Productos que llegaron o bajaron de su umbral minimo (RF6).
 *
 * Es la consulta que contesta "¿que tengo que reponer?", que es literalmente el
 * ejemplo que da la Historia de Usuario. Ordena por lo lejos que quedo cada uno
 * de su umbral, asi lo primero que se nombra es lo mas urgente y no lo primero
 * alfabeticamente.
 *
 * Compara contra el saldo total del comercio, no contra el de cada ubicacion:
 * tener el umbral cubierto entre el deposito y el salon significa que no hay
 * que comprar, aunque en el salon no quede nada. Mover entre ubicaciones es
 * otro problema, y lo resuelve la transferencia de HU-12.
 */
export async function productosParaReponer(comercioId, { limite } = {}) {
  const filas = await db
    .select({
      id: producto.id,
      nombre: producto.nombre,
      categoria: producto.categoria,
      unidadMedida: producto.unidadMedida,
      umbralMinimo: producto.umbralMinimo,
      enStock: TOTAL_EN_STOCK.mapWith(Number),
    })
    .from(producto)
    .leftJoin(
      stock,
      and(
        eq(stock.productoId, producto.id),
        eq(stock.comercioId, comercioId),
      ),
    )
    .where(
      and(eq(producto.comercioId, comercioId), eq(producto.activo, true)),
    )
    .groupBy(
      producto.id,
      producto.nombre,
      producto.categoria,
      producto.unidadMedida,
      producto.umbralMinimo,
    )
    .having(sql`${TOTAL_EN_STOCK} <= ${producto.umbralMinimo}`)
    .orderBy(sql`${TOTAL_EN_STOCK} - ${producto.umbralMinimo} asc`)
    .limit(acotar(limite, LIMITE_POR_DEFECTO, LIMITE_MAXIMO));

  return filas.map((fila) => ({
    ...fila,
    // Explicito para que el modelo no tenga que restar: cuanto falta para
    // volver al umbral. Los productos justo en el umbral dan 0.
    faltanteHastaElUmbral: Math.max(fila.umbralMinimo - fila.enStock, 0),
  }));
}

/**
 * Productos activos que coinciden con lo que nombro el usuario.
 *
 * Busca por nombre parcial y por codigo de barras exacto en la misma consulta,
 * porque quien pregunta puede decir "¿cuanta coca me queda?" o pasar el codigo
 * leido del envase, y desde el texto no siempre se distingue cual de las dos
 * cosas es. La comparten el stock de un producto y sus proveedores (HU-33),
 * para que "coca" encuentre lo mismo en las dos preguntas.
 */
async function buscarProductos(comercioId, texto, limite) {
  return db
    .select({
      id: producto.id,
      nombre: producto.nombre,
      codigoBarras: producto.codigoBarras,
      unidadMedida: producto.unidadMedida,
      umbralMinimo: producto.umbralMinimo,
      activo: producto.activo,
    })
    .from(producto)
    .where(
      and(
        eq(producto.comercioId, comercioId),
        eq(producto.activo, true),
        or(
          // El `%` va escapado por el driver: `ilike` recibe el patron como
          // parametro, asi que un nombre con `%` adentro se busca literal.
          ilike(producto.nombre, `%${texto}%`),
          eq(producto.codigoBarras, texto),
        ),
      ),
    )
    .orderBy(asc(producto.nombre))
    .limit(acotar(limite, 5, LIMITE_MAXIMO));
}

/**
 * Stock de los productos que coinciden con lo que nombro el usuario.
 *
 * Busca por nombre parcial y por codigo de barras exacto en la misma consulta,
 * porque quien pregunta puede decir "¿cuanta coca me queda?" o pasar el codigo
 * leido del envase, y desde el texto no siempre se distingue cual de las dos
 * cosas es.
 *
 * Devuelve varias coincidencias a proposito. Si hay tres presentaciones de lo
 * mismo, el asistente las puede nombrar y repreguntar; si esta funcion eligiera
 * una sola, estaria adivinando en la capa equivocada.
 */
export async function stockDeProducto(comercioId, { busqueda, limite } = {}) {
  const texto = typeof busqueda === "string" ? busqueda.trim() : "";

  // Sin texto la consulta traeria el catalogo entero ordenado por nombre, que
  // no es lo que se pregunto. Es un caso real: el modelo puede llamar a la
  // herramienta sin argumento cuando la pregunta fue vaga.
  if (!texto) {
    return [];
  }

  const coincidencias = await buscarProductos(comercioId, texto, limite);

  if (coincidencias.length === 0) {
    return [];
  }

  // Una sola consulta para todas las coincidencias, en vez de una por producto:
  // son pocas, pero cada viaje a Neon se paga en latencia y RNF2 da 5 segundos
  // para todo, incluido el ida y vuelta al modelo.
  const ids = coincidencias.map((fila) => fila.id);

  const saldos = await db
    .select({
      productoId: stock.productoId,
      ubicacionNombre: ubicacion.nombre,
      cantidad: stock.cantidad,
    })
    .from(stock)
    .innerJoin(ubicacion, eq(ubicacion.id, stock.ubicacionId))
    .where(
      and(eq(stock.comercioId, comercioId), inArray(stock.productoId, ids)),
    )
    .orderBy(asc(ubicacion.nombre));

  return coincidencias.map((fila) => {
    const porUbicacion = saldos
      .filter((saldo) => saldo.productoId === fila.id)
      .map(({ ubicacionNombre, cantidad }) => ({
        ubicacion: ubicacionNombre,
        cantidad,
      }));

    const total = porUbicacion.reduce((suma, { cantidad }) => suma + cantidad, 0);

    return {
      id: fila.id,
      nombre: fila.nombre,
      codigoBarras: fila.codigoBarras,
      unidadMedida: fila.unidadMedida,
      umbralMinimo: fila.umbralMinimo,
      enStock: total,
      porDebajoDelUmbral: total <= fila.umbralMinimo,
      porUbicacion,
    };
  });
}

/**
 * Ultimos movimientos del libro, opcionalmente filtrados por tipo.
 *
 * Contesta las preguntas sobre lo que paso ("¿que vendi esta semana?", "¿hubo
 * mermas?"). No repite la paginacion de HU-14: al asistente no le sirve la
 * pagina tres, le sirve lo ultimo y poco.
 */
export async function movimientosRecientes(
  comercioId,
  { dias, tipo, limite } = {},
) {
  const ventana = acotar(dias, DIAS_POR_DEFECTO, DIAS_MAXIMOS);
  const desde = new Date(Date.now() - ventana * 24 * 60 * 60 * 1000);

  const condiciones = [
    eq(movimiento.comercioId, comercioId),
    gte(movimiento.fecha, desde),
  ];

  // El tipo llega desde el modelo, asi que puede ser cualquier cosa. Se valida
  // contra el enum en vez de mandarlo a Postgres: un valor invalido rompe el
  // cast a `tipo_movimiento` con un 22P02 y saldria como 500.
  if (tipo && TIPOS_DE_MOVIMIENTO.includes(tipo)) {
    condiciones.push(eq(movimiento.tipo, tipo));
  }

  const filas = await db
    .select({
      fecha: movimiento.fecha,
      tipo: movimiento.tipo,
      cantidad: movimiento.cantidad,
      motivo: movimiento.motivo,
      producto: producto.nombre,
      unidadMedida: producto.unidadMedida,
      ubicacion: ubicacion.nombre,
    })
    .from(movimiento)
    .innerJoin(producto, eq(producto.id, movimiento.productoId))
    .innerJoin(ubicacion, eq(ubicacion.id, movimiento.ubicacionId))
    .where(and(...condiciones))
    .orderBy(desc(movimiento.fecha), desc(movimiento.id))
    .limit(acotar(limite, LIMITE_POR_DEFECTO, LIMITE_MAXIMO));

  return { desde, dias: ventana, movimientos: filas };
}

/**
 * Que paso en el comercio en la ventana pedida, agrupado por tipo.
 *
 * Es el "¿como viene el dia?" — una sola fila por tipo con cuantos movimientos
 * hubo y cuantas unidades se movieron. Agrupar en SQL y no en JS es lo que hace
 * que la respuesta entre en pocos tokens aunque el dia haya tenido mil ventas.
 */
export async function resumenDeActividad(comercioId, { dias } = {}) {
  const ventana = acotar(dias, 1, DIAS_MAXIMOS);
  const desde = new Date(Date.now() - ventana * 24 * 60 * 60 * 1000);

  const porTipo = await db
    .select({
      tipo: movimiento.tipo,
      movimientos: sql`count(*)`.mapWith(Number),
      unidades: sql`coalesce(sum(${movimiento.cantidad}), 0)`.mapWith(Number),
    })
    .from(movimiento)
    .where(
      and(
        eq(movimiento.comercioId, comercioId),
        gte(movimiento.fecha, desde),
      ),
    )
    .groupBy(movimiento.tipo)
    .orderBy(asc(movimiento.tipo));

  return { desde, dias: ventana, porTipo };
}

/**
 * Rotacion de los productos que tienen existencias (HU-27, RF6).
 *
 * Es el insumo del analisis de baja rotacion: por cada producto con stock,
 * cuantas ventas tuvo en la ventana. Quien decide que es "poca rotacion" es
 * `asistente.recomendaciones.service.js`; aca solo se miden los hechos.
 *
 * Devuelve tambien `ventasDelComercio`, que es el total de ventas de la ventana
 * y no la suma de las de estos productos: incluye las de productos sin stock o
 * dados de baja. Es el numero con el que se decide si hay histórico suficiente
 * para hablar de rotacion, y para eso tiene que contar todo lo que se vendio.
 *
 * Son DOS consultas y no una a proposito. Juntar `stock` y `movimiento` en el
 * mismo `GROUP BY` multiplica las filas —cada saldo por cada movimiento— y
 * arruina las dos sumas a la vez. El cruce sale mas barato en JS que el
 * `DISTINCT` o el subselect que haria falta para evitarlo, y se lee mejor.
 */
export async function rotacionDeProductos(comercioId, { dias } = {}) {
  const ventana = acotar(dias, 30, DIAS_MAXIMOS);
  const desde = new Date(Date.now() - ventana * 24 * 60 * 60 * 1000);

  // Solo los que ya existian cuando empezo la ventana: un producto dado de
  // alta ayer no tiene poca rotacion, tiene poca historia. Sin este filtro,
  // cargar el catalogo genera una recomendacion por cada producto nuevo.
  const candidatos = await db
    .select({
      id: producto.id,
      nombre: producto.nombre,
      categoria: producto.categoria,
      unidadMedida: producto.unidadMedida,
      enStock: TOTAL_EN_STOCK.mapWith(Number),
    })
    .from(producto)
    .leftJoin(
      stock,
      and(eq(stock.productoId, producto.id), eq(stock.comercioId, comercioId)),
    )
    .where(
      and(
        eq(producto.comercioId, comercioId),
        eq(producto.activo, true),
        lte(producto.createdAt, desde),
      ),
    )
    .groupBy(
      producto.id,
      producto.nombre,
      producto.categoria,
      producto.unidadMedida,
    )
    // Sin existencias no hay nada que recomendar: lo que no se vende y no se
    // tiene no inmoviliza plata. Esos casos los cubre `productosParaReponer`.
    .having(sql`${TOTAL_EN_STOCK} > 0`)
    .orderBy(sql`${TOTAL_EN_STOCK} desc`, asc(producto.nombre))
    .limit(CANDIDATOS_MAXIMOS);

  const ventas = await db
    .select({
      productoId: movimiento.productoId,
      ventas: sql`count(*)`.mapWith(Number),
      // Las ventas se guardan con `cantidad` NEGATIVA (`SIGNO_POR_TIPO` en
      // movimientos.service.js), asi que las unidades vendidas son la suma
      // dada vuelta. Un `sum()` sin el menos devuelve unidades negativas y
      // cualquier umbral que se compare contra eso queda al revés.
      unidadesVendidas: sql`-coalesce(sum(${movimiento.cantidad}), 0)`.mapWith(
        Number,
      ),
    })
    .from(movimiento)
    .where(
      and(
        eq(movimiento.comercioId, comercioId),
        eq(movimiento.tipo, "venta"),
        gte(movimiento.fecha, desde),
      ),
    )
    .groupBy(movimiento.productoId);

  const porProducto = new Map(ventas.map((fila) => [fila.productoId, fila]));

  return {
    desde,
    dias: ventana,
    ventasDelComercio: ventas.reduce((suma, fila) => suma + fila.ventas, 0),
    productos: candidatos.map((fila) => {
      const medido = porProducto.get(fila.id);

      return {
        ...fila,
        // El criterio de rotacion se apoya en la CANTIDAD DE VENTAS y no en
        // las unidades: es inmune al signo, que es la parte del dominio facil
        // de escribir al revés.
        ventas: medido?.ventas ?? 0,
        unidadesVendidas: medido?.unidadesVendidas ?? 0,
      };
    }),
  };
}

/* ---------------------------------------------------------------------------
 * Proveedores, compras e indicadores (HU-33)
 *
 * Lo que el asistente no sabia contestar desde el Sprint 2, aunque los datos
 * existen desde E3 (HU-19 a HU-21) y E4 (HU-22 a HU-24). Mismo criterio que las
 * de arriba: los numeros los calcula Postgres, el modelo solo elige cual
 * llamar.
 * ------------------------------------------------------------------------- */

/** Cuantos productos de un proveedor se nombran antes de cortar. */
const PRODUCTOS_POR_PROVEEDOR = 10;

/** Ventana por defecto, en dias, de las preguntas sobre compras e indicadores. */
const DIAS_POR_DEFECTO_GESTION = 30;

/**
 * Los datos de contacto de un proveedor, que es lo que se pregunta ("¿cual es
 * el telefono de X?"). No incluye `activo` ni fechas: el asistente solo nombra
 * proveedores activos, y para el resto esta la pantalla de Proveedores.
 */
const CONTACTO_DEL_PROVEEDOR = {
  id: proveedor.id,
  nombre: proveedor.nombre,
  contacto: proveedor.contacto,
  telefono: proveedor.telefono,
  correo: proveedor.correo,
  rubro: proveedor.rubro,
  condicionesPago: proveedor.condicionesPago,
};

function textoDeBusqueda(busqueda) {
  return typeof busqueda === "string" ? busqueda.trim() : "";
}

function sinId({ id: _id, ...resto }) {
  return resto;
}

/**
 * Datos de contacto de los proveedores activos que coinciden con lo nombrado
 * (HU-19), con los productos que provee cada uno (HU-20).
 *
 * Busca en el nombre, en la persona de contacto y en el rubro: "¿el telefono
 * de Juan?" o "¿quien me trae las bebidas?" son preguntas reales y ninguna
 * dice el nombre del proveedor. Sin texto lista los proveedores del comercio,
 * que es "¿quienes son mis proveedores?".
 */
export async function datosDeProveedor(comercioId, { busqueda, limite } = {}) {
  const texto = textoDeBusqueda(busqueda);

  const condiciones = [
    eq(proveedor.comercioId, comercioId),
    eq(proveedor.activo, true),
  ];

  if (texto) {
    condiciones.push(
      or(
        ilike(proveedor.nombre, `%${texto}%`),
        ilike(proveedor.contacto, `%${texto}%`),
        ilike(proveedor.rubro, `%${texto}%`),
      ),
    );
  }

  const proveedores = await db
    .select(CONTACTO_DEL_PROVEEDOR)
    .from(proveedor)
    .where(and(...condiciones))
    .orderBy(asc(proveedor.nombre))
    .limit(acotar(limite, texto ? 5 : LIMITE_POR_DEFECTO, LIMITE_MAXIMO));

  if (proveedores.length === 0) {
    return [];
  }

  const productos = await db
    .select({
      proveedorId: productoProveedor.proveedorId,
      nombre: producto.nombre,
    })
    .from(productoProveedor)
    .innerJoin(producto, eq(producto.id, productoProveedor.productoId))
    .where(
      and(
        eq(productoProveedor.comercioId, comercioId),
        eq(producto.activo, true),
        inArray(
          productoProveedor.proveedorId,
          proveedores.map((fila) => fila.id),
        ),
      ),
    )
    .orderBy(asc(producto.nombre));

  return proveedores.map((fila) => {
    const suyos = productos
      .filter((p) => p.proveedorId === fila.id)
      .map((p) => p.nombre);

    return {
      ...sinId(fila),
      totalProductos: suyos.length,
      productos: suyos.slice(0, PRODUCTOS_POR_PROVEEDOR),
    };
  });
}

/**
 * A quien se le compra un producto (HU-20), con el contacto de cada proveedor.
 *
 * Es "¿a quien le compro la yerba?": se buscan los productos igual que en el
 * stock y se traen sus proveedores activos en una sola consulta mas. Un
 * producto sin proveedores asociados viaja con la lista vacia, para que el
 * asistente diga que no tiene ninguno cargado en vez de "no lo encontre".
 */
export async function proveedoresDeProducto(
  comercioId,
  { busqueda, limite } = {},
) {
  const texto = textoDeBusqueda(busqueda);

  if (!texto) {
    return [];
  }

  const coincidencias = await buscarProductos(comercioId, texto, limite);

  if (coincidencias.length === 0) {
    return [];
  }

  const asociados = await db
    .select({ productoId: productoProveedor.productoId, ...CONTACTO_DEL_PROVEEDOR })
    .from(productoProveedor)
    .innerJoin(proveedor, eq(proveedor.id, productoProveedor.proveedorId))
    .where(
      and(
        eq(productoProveedor.comercioId, comercioId),
        eq(proveedor.activo, true),
        inArray(
          productoProveedor.productoId,
          coincidencias.map((fila) => fila.id),
        ),
      ),
    )
    .orderBy(asc(proveedor.nombre));

  return coincidencias.map((fila) => ({
    nombre: fila.nombre,
    codigoBarras: fila.codigoBarras,
    unidadMedida: fila.unidadMedida,
    proveedores: asociados
      .filter((a) => a.productoId === fila.id)
      .map(({ productoId: _productoId, ...contacto }) => sinId(contacto)),
  }));
}

/**
 * Que se le compro a un proveedor en los ultimos `dias` (HU-21), agrupado por
 * producto.
 *
 * Agrupado y no fila por fila: "¿que le compre a X este mes?" se contesta con
 * "40 yerbas y 12 azucares", no con cuarenta renglones. Igual que el historial
 * de HU-21, sin montos —el modelo no guarda precios— y con los proveedores
 * dados de baja incluidos: se les compro igual.
 */
export async function comprasAProveedor(
  comercioId,
  { busqueda, dias, limite } = {},
) {
  const texto = textoDeBusqueda(busqueda);
  const ventana = acotar(dias, DIAS_POR_DEFECTO_GESTION, DIAS_MAXIMOS);
  const desde = new Date(Date.now() - ventana * 24 * 60 * 60 * 1000);

  if (!texto) {
    return { desde, dias: ventana, proveedores: [] };
  }

  const proveedores = await db
    .select({ id: proveedor.id, nombre: proveedor.nombre })
    .from(proveedor)
    .where(
      and(
        eq(proveedor.comercioId, comercioId),
        ilike(proveedor.nombre, `%${texto}%`),
      ),
    )
    .orderBy(asc(proveedor.nombre))
    .limit(acotar(limite, 3, 5));

  if (proveedores.length === 0) {
    return { desde, dias: ventana, proveedores: [] };
  }

  const unidades = sql`coalesce(sum(${movimiento.cantidad}), 0)`;

  const filas = await db
    .select({
      proveedorId: movimiento.proveedorId,
      producto: producto.nombre,
      unidadMedida: producto.unidadMedida,
      compras: sql`count(*)`.mapWith(Number),
      unidades: unidades.mapWith(Number),
      ultimaCompra: max(movimiento.fecha),
    })
    .from(movimiento)
    .innerJoin(producto, eq(producto.id, movimiento.productoId))
    .where(
      and(
        eq(movimiento.comercioId, comercioId),
        eq(movimiento.tipo, "compra"),
        gte(movimiento.fecha, desde),
        inArray(
          movimiento.proveedorId,
          proveedores.map((fila) => fila.id),
        ),
      ),
    )
    .groupBy(
      movimiento.proveedorId,
      producto.id,
      producto.nombre,
      producto.unidadMedida,
    )
    .orderBy(sql`${unidades} desc`, asc(producto.nombre));

  return {
    desde,
    dias: ventana,
    proveedores: proveedores.map(({ id, nombre }) => {
      const suyas = filas.filter((fila) => fila.proveedorId === id);
      const ultimas = suyas
        .map((fila) => fila.ultimaCompra)
        .filter(Boolean)
        .map((fecha) => new Date(fecha).getTime());

      return {
        nombre,
        compras: suyas.reduce((suma, fila) => suma + fila.compras, 0),
        unidades: suyas.reduce((suma, fila) => suma + fila.unidades, 0),
        ultimaCompra: ultimas.length ? new Date(Math.max(...ultimas)) : null,
        productos: suyas
          .slice(0, PRODUCTOS_POR_PROVEEDOR)
          .map(({ proveedorId: _p, ultimaCompra: _u, ...resto }) => resto),
      };
    }),
  };
}

/**
 * Los indicadores del negocio de los ultimos `dias` (HU-22 a HU-24): lo mas
 * vendido, lo que tiene stock y no se vende, y las compras por proveedor.
 *
 * No recalcula nada: los KPIs salen de `obtenerKpis`, la misma funcion (y la
 * misma cache) que el dashboard, asi el asistente y la pantalla no pueden dar
 * numeros distintos. "Lo que no se vende" sale de `rotacionDeProductos`
 * (HU-27), que trae los nombres y no solo cuantos son.
 *
 * Devuelve un resumen chico y no los KPIs enteros: la serie por dia y el
 * detalle por ubicacion son para graficar, y en el contexto del modelo solo
 * suman tokens y latencia (RNF2).
 *
 * Quien puede llamarla lo decide `asistente.service.js` con la matriz de
 * permisos (`kpi:read`): esta funcion no sabe de roles, igual que el resto.
 */
export async function indicadoresDelNegocio(comercioId, { dias } = {}) {
  const ventana = acotar(dias, DIAS_POR_DEFECTO_GESTION, DIAS_MAXIMOS);

  const [kpis, rotacion] = await Promise.all([
    obtenerKpis(comercioId, { dias: String(ventana) }),
    rotacionDeProductos(comercioId, { dias: ventana }),
  ]);

  const sinVentas = rotacion.productos.filter((p) => p.ventas === 0);
  const compras = kpis.comprasPorProveedor;

  return {
    dias: ventana,
    stock: {
      productos: kpis.stock.productos,
      sinStock: kpis.stock.sinStock,
      bajoUmbral: kpis.stock.bajoUmbral,
    },
    ventas: {
      ventas: kpis.rotacion.ventas,
      unidadesVendidas: kpis.rotacion.unidadesVendidas,
    },
    masVendidos: kpis.rotacion.masVendidos.map((mv) => ({
      producto: mv.producto.nombre,
      unidadMedida: mv.producto.unidadMedida,
      ventas: mv.ventas,
      unidadesVendidas: mv.unidadesVendidas,
      stockActual: mv.stockActual,
      diasDeCobertura: mv.diasDeCobertura,
    })),
    conStockYSinVentas: {
      cantidad: sinVentas.length,
      productos: sinVentas.slice(0, LIMITE_POR_DEFECTO).map((p) => ({
        producto: p.nombre,
        unidadMedida: p.unidadMedida,
        enStock: p.enStock,
      })),
    },
    comprasPorProveedor: {
      compras: compras.compras,
      unidades: compras.unidades,
      proveedores: compras.proveedores.map((fila) => ({
        proveedor: fila.proveedor.nombre,
        compras: fila.compras,
        unidades: fila.unidades,
      })),
      sinProveedor: compras.sinProveedor,
    },
  };
}
