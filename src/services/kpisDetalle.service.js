import { sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { ErrorDeNegocio } from "../lib/errores.js";
import {
  movimiento,
  producto,
  proveedor,
  stock,
  ubicacion,
} from "../db/schema.js";
import {
  LIMITE_HISTORIAL_MAXIMO,
  LIMITE_HISTORIAL_POR_DEFECTO,
  leerEnteroPositivo,
  leerUuidOpcional,
} from "./movimientos.service.js";
import {
  ALCANCE_STOCK_ACTUAL,
  ISO_UTC,
  diasDeCobertura,
  validarParametrosKpis,
  ventanaDeKpis,
} from "./kpis.service.js";

/**
 * Detalle (drill-down) de un KPI del dashboard (HU-24, RF7).
 *
 * "Ampliar un KPI para ver su detalle para entender que lo compone": el panel
 * de HU-22 muestra numeros agregados —`bajoUmbral: 5`, `unidades: 600`— y esto
 * lista las filas que los forman, paginadas.
 *
 * Archivo propio y no dentro de kpis.service.js, por lo mismo que
 * comprasProveedor.service.js (HU-21): es un sub-recurso del modulo, y
 * mantenerlo aparte deja quieto el calculo y la cache de HU-22. De
 * kpis.service.js solo se CONSUME (la ventana, el alcance, `diasDeCobertura`);
 * no se modifica nada.
 *
 * El `comercioId` llega primero y sale siempre de la sesion, nunca de la query
 * string. Solo lee.
 *
 * ---------------------------------------------------------------------------
 * EL CONTRATO: EL DETALLE TIENE QUE COINCIDIR CON EL KPI (SCRUM-148).
 *
 * Eso es un requisito de diseño, no de QA, y el KPI se sirve CACHEADO. Se
 * resuelve con dos garantias de distinta fuerza, y conviene no confundirlas:
 *
 * 1. ABSOLUTA, y no depende de la cache: la suma de `items` recorriendo todas
 *    las paginas es igual a `total`. Las filas y los totales salen de la MISMA
 *    sentencia, o sea de la misma foto de la base — el mismo argumento que usa
 *    `consultarKpis` de HU-22 para traer los cinco bloques juntos.
 *
 * 2. CONDICIONAL, contra el panel: un `GET /api/kpis` y este endpoint con los
 *    mismos parametros de periodo devuelven los mismos totales SALVO que una
 *    escritura caiga entre los dos pedidos. El motivo es que la cache de HU-22
 *    nunca sirve una entrada cuya huella difiera de la actual, y la huella
 *    cubre las cuatro tablas que alimentan los KPIs: su TTL de 60 s solo
 *    ACORTA la vida de una entrada, no puede extender una vieja mas alla de
 *    una escritura. La discrepancia posible, entonces, no es de la cache del
 *    servidor: es del panel ya dibujado en el browser, que muestra el numero
 *    viejo hasta que el cliente refresca. `generadoEn` es lo que le permite
 *    darse cuenta —si el del detalle es posterior, son dos fotos distintas—.
 *
 * Por eso el detalle NO lee la cache, NO la invalida y NO se cachea:
 *
 * - Leer el `total` de la entrada cacheada del panel lo haria coincidir por
 *   construccion, pero rompe la garantia 1 —`total` e `items` vendrian de
 *   fotos distintas— y obliga a un camino de fallback para cuando no hay
 *   entrada (un drill-down sin haber cargado el panel, o una entrada
 *   desalojada por el tope de 500), o sea dos comportamientos para un campo.
 * - Cachear el detalle multiplica el espacio de claves por indicador, pagina,
 *   limite y filtros, y con el tope de 500 entradas eso hace thrashing de la
 *   cache del panel, que es la que sostiene RNF2.
 * ---------------------------------------------------------------------------
 *
 * ---------------------------------------------------------------------------
 * LIMITACION CONOCIDA: no hay montos, igual que en HU-21 y HU-22.
 *
 * El modelo no guarda precios ni costos (ni en `movimiento`, ni en `producto`,
 * ni en `producto_proveedor`), asi que el desglose es de VOLUMEN: unidades y
 * cantidad de operaciones.
 *
 * El campo NO esta en los tres indicadores, y la asimetria es deliberada:
 *
 * - En `rotacion` y en `comprasPorProveedor`, `total.montos` viaja
 *   explicitamente en `null`, para que el cliente no tenga que adivinar si
 *   falta o si es cero.
 *
 * - En `stock` el campo NO VIAJA. No es un olvido: el bloque `stock` de
 *   `GET /api/kpis` tampoco lo lleva, y el panel es la unica referencia que
 *   este detalle tiene que espejar. Agregarle `montos: null` aca lo haria
 *   divergir del panel, asi que si algun dia hay que agregarlo, se agrega en
 *   los dos a la vez.
 *
 * La forma esta pensada para que agregar montos sea ADITIVO: cada fila de
 * `items` es un objeto y los totales viven en un objeto `total`, asi que el dia
 * que exista el costo de las compras solo hay que sumar una clave `montos` en
 * cada fila y poblar `total.montos` donde corresponda, sin tocar ningun campo
 * de este contrato.
 * ---------------------------------------------------------------------------
 */

/**
 * Los tres indicadores, con el nombre EXACTO del bloque en `GET /api/kpis`.
 *
 * Que la clave de la URL sea la misma clave del JSON del panel no es cosmetico:
 * deja al Frontend mapear bloque -> drill-down sin una tabla de traduccion en
 * el medio, que es justo el lugar donde los nombres se despegan.
 */
export const INDICADORES = ["stock", "rotacion", "comprasPorProveedor"];

/** Los tres cubos excluyentes de `stock`, con los nombres del panel. */
export const ESTADOS_DE_STOCK = ["sinStock", "bajoUmbral", "normal"];

/**
 * Lo que dice `alcance` cuando el bloque SI sigue al periodo.
 *
 * El de `stock` es `ALCANCE_STOCK_ACTUAL` y lo trae kpis.service.js: es el
 * mismo valor que ya viaja en el panel, no una copia.
 */
export const ALCANCE_PERIODO = "periodo";

/** Los filtros que solo tienen sentido en `stock`. */
const FILTROS_DE_STOCK = ["estado", "sinVentas", "ubicacionId"];

const vacio = (valor) => valor === undefined || valor === null || valor === "";

/**
 * Valida y normaliza la query string del detalle.
 *
 * Pura, sin base, como `validarFiltrosCompras` (HU-21) y `validarFiltrosKpis`
 * (HU-22): se testea sola. Devuelve solo los campos conocidos, asi que un
 * `comercioId` que venga en la URL se pierde aca.
 *
 * NO valida fechas: eso lo hace `validarParametrosKpis` (HU-23), que es el
 * unico lugar donde viven esas reglas. Si el detalle tuviera su propia
 * validacion de periodo podria aceptar un recorte distinto al del panel, y el
 * criterio de SCRUM-148 se caeria por diseño.
 */
export function validarFiltrosDetalle(indicadorCrudo, query = {}) {
  // 400 y no 404: `indicador` no es el id de un recurso que pueda existir o
  // no, es un enum cerrado y conocido de antemano que viaja en el path por
  // comodidad de URL. El 404 de este repo esta reservado para "un UUID que no
  // resuelve a una fila tuya" (ver `exigirProveedorDelHistorial` de HU-21), y
  // aca un 404 ademas seria indistinguible de una ruta mal tipeada.
  if (!INDICADORES.includes(indicadorCrudo)) {
    throw new ErrorDeNegocio(
      `El indicador no existe: los indicadores son ${INDICADORES.map(
        (nombre) => `"${nombre}"`,
      ).join(", ")}`,
      400,
    );
  }

  const indicador = indicadorCrudo;

  // Aceptar un filtro y despues ignorarlo es peor que no aceptarlo: la misma
  // regla por la que `validarFiltrosCompras` no expone los filtros que su
  // endpoint no usa. Un `estado` en el detalle de rotacion seria un recorte
  // que el usuario cree que aplico y no aplico.
  if (indicador !== "stock") {
    for (const nombre of FILTROS_DE_STOCK) {
      if (!vacio(query[nombre])) {
        throw new ErrorDeNegocio(
          `El parámetro "${nombre}" solo aplica al detalle de "stock"`,
          400,
        );
      }
    }
  }

  const limite = leerEnteroPositivo(
    query.limite,
    LIMITE_HISTORIAL_POR_DEFECTO,
    "limite",
  );

  const filtros = {
    indicador,
    pagina: leerEnteroPositivo(query.pagina, 1, "pagina"),
    // Se recorta en vez de rechazar, igual que HU-14 y HU-21: pedir de mas no
    // es un error del usuario, y el tope solo protege a la base.
    limite: Math.min(limite, LIMITE_HISTORIAL_MAXIMO),
  };

  if (indicador !== "stock") {
    return filtros;
  }

  if (!vacio(query.estado) && !ESTADOS_DE_STOCK.includes(query.estado)) {
    throw new ErrorDeNegocio(
      `El parámetro "estado" no es válido: los estados son ${ESTADOS_DE_STOCK.map(
        (nombre) => `"${nombre}"`,
      ).join(", ")}`,
      400,
    );
  }

  // `sinVentas` y `estado` son ORTOGONALES, no cuatro cubos: un producto puede
  // ser `normal` y ademas no haber vendido nada en el periodo. Por eso son dos
  // parametros y `sinVentas` no es un valor de `estado`.
  if (!vacio(query.sinVentas) && query.sinVentas !== "true") {
    throw new ErrorDeNegocio(
      'El parámetro "sinVentas" solo acepta el valor "true"',
      400,
    );
  }

  return {
    ...filtros,
    estado: vacio(query.estado) ? undefined : query.estado,
    sinVentas: query.sinVentas === "true",
    // 400 y no 404 para un id que no es UUID, como `leerUuidOpcional` de
    // HU-14: el filtro por `comercio_id` hace que una ubicacion de otro
    // comercio simplemente no devuelva filas, asi que lo unico que hay que
    // rechazar es lo que haria fallar la query con 22P02.
    ubicacionId: leerUuidOpcional(query.ubicacionId, "ubicacionId"),
  };
}

/* ---------------------------------------------------------------------------
 * Consulta
 * ------------------------------------------------------------------------- */

/**
 * Un numero que llega de un agregado de Postgres.
 *
 * `SUM(integer)` y `COUNT(*)` devuelven `bigint`, y aunque `json_build_object`
 * los serializa como numero JSON, un valor mas grande que el entero seguro de
 * JavaScript se redondearia en silencio. Mismo criterio que `enteroDeAgregado`
 * de HU-21: preferible fallar a informar un numero que miente.
 */
function entero(valor, campo) {
  const numero = Number(valor ?? 0);

  if (!Number.isSafeInteger(numero)) {
    throw new ErrorDeNegocio(
      `El total de "${campo}" es demasiado grande para informarlo`,
      500,
    );
  }

  return numero;
}

/** Valida cada campo numerico de un objeto de totales que vino de la base. */
function totalesSeguros(totales) {
  const seguros = {};

  for (const [campo, valor] of Object.entries(totales)) {
    seguros[campo] =
      typeof valor === "number" ? entero(valor, campo) : valor;
  }

  return seguros;
}

/**
 * El filtro del libro de la ventana, con los DOS extremos inclusive (HU-23).
 *
 * Es exactamente el mismo que usa `consultarKpis` de HU-22, y a proposito: si
 * los dos endpoints acotaran distinto, el detalle mostraria un recorte
 * distinto al del panel. Pega contra `movimiento_comercio_tipo_fecha_idx`
 * (`comercio_id, tipo, fecha`), asi que es un rango del indice y no un
 * recorrido del libro.
 *
 * ISO explicito y no el `Date`: en un `sql` crudo el driver serializaria el
 * Date con la zona del proceso y, contra un `timestamp` sin zona, Postgres la
 * descartaria.
 */
function delLibro(comercioId, tipo, ventana) {
  return sql`
    m.comercio_id = ${comercioId}
      and m.tipo = ${tipo}
      and m.fecha >= ${ventana.desde.toISOString()}::timestamp
      and m.fecha <= ${ventana.hasta.toISOString()}::timestamp
  `;
}

/**
 * El detalle de `rotacion`: los productos que se vendieron en el periodo.
 *
 * Es el MISMO ranking que `masVendidos` del panel —mismas columnas, mismo
 * orden `unidades desc, nombre, id`— pero sin el tope de 5. De ahi sale una
 * propiedad que se testea: con `limite >= 5`, la pagina 1 arranca con
 * exactamente las filas que mostro el panel.
 *
 * Una sola sentencia: el CTE agrupa una vez y encima van la pagina y los
 * totales, asi los dos salen de la misma foto (ver la garantia 1 del
 * encabezado). HU-21 corre las filas y el resumen en dos consultas con
 * `Promise.all`, que son dos fotos y podrian, en principio, no cerrar.
 *
 * El `OFFSET` es seguro aca porque lo que se pagina es el conjunto AGRUPADO,
 * cuyo tamaño lo acota el catalogo de productos (cientos), no el libro de
 * movimientos, que es la tabla que crece.
 */
async function detalleDeRotacion(comercioId, ventana, filtros) {
  const { rows } = await db.execute(sql`
    with ventas as (
      select m.producto_id,
             count(*) as ventas,
             -- Las ventas se guardan con cantidad NEGATIVA (SIGNO_POR_TIPO
             -- en movimientos.service.js), asi que las unidades vendidas son
             -- la suma dada vuelta, igual que en el panel.
             -coalesce(sum(m.cantidad), 0) as unidades
      from ${movimiento} m
      where ${delLibro(comercioId, "venta", ventana)}
      group by m.producto_id
    )
    select
      (
        select json_build_object(
          'ventas', coalesce(sum(v.ventas), 0),
          'unidadesVendidas', coalesce(sum(v.unidades), 0),
          'productos', count(*)
        )
        from ventas v
      ) as total,

      (select count(*) from ventas) as filas,

      (
        select coalesce(
          json_agg(f order by f.unidades desc, f.nombre, f.id),
          '[]'::json
        )
        from (
          select p.id,
                 p.nombre,
                 p.categoria,
                 p.unidad_medida as "unidadMedida",
                 p.activo,
                 v.ventas,
                 v.unidades,
                 -- De AHORA y no del periodo, igual que en masVendidos: sale
                 -- de la tabla stock, que es la cache del saldo actual.
                 (
                   select coalesce(sum(s.cantidad), 0)
                   from ${stock} s
                   where s.producto_id = p.id and s.comercio_id = ${comercioId}
                 ) as "stockActual"
          from ventas v
          -- Sin filtrar por producto.activo: si se vendio, se vendio. Es el
          -- mismo criterio que masVendidos, y esconder un producto dado de
          -- baja haria que el desglose no sumara el total.
          join ${producto} p on p.id = v.producto_id
          order by v.unidades desc, p.nombre, p.id
          limit ${filtros.limite}
          offset ${(filtros.pagina - 1) * filtros.limite}
        ) f
      ) as items
  `);

  const fila = rows[0];

  return {
    total: {
      ...totalesSeguros(fila.total),
      // Ver la limitacion del encabezado: el modelo no tiene precios.
      montos: null,
    },
    filas: entero(fila.filas, "paginacion.total"),
    items: fila.items.map((item) => ({
      producto: {
        id: item.id,
        nombre: item.nombre,
        categoria: item.categoria,
        unidadMedida: item.unidadMedida,
        activo: item.activo,
      },
      ventas: item.ventas,
      unidadesVendidas: item.unidades,
      stockActual: item.stockActual,
      // Reusado de HU-22 y no recalculado: es el mismo numero que el panel
      // muestra para el mismo producto y el mismo periodo.
      diasDeCobertura: diasDeCobertura(
        item.stockActual,
        item.unidades,
        ventana.dias,
      ),
    })),
  };
}

/**
 * El detalle de `comprasPorProveedor`: a quien se le compro en el periodo.
 *
 * El mismo ranking que el panel, sin el tope de 8. Esta es la via para ver
 * justo lo que el panel esconde en `otros`, que es el valor de usuario mas
 * claro de la HU.
 *
 * El grupo SIN proveedor entra como una fila con `proveedor: null` en vez de
 * quedar afuera: asi la suma de `items` cierra contra `total` incluyendo esas
 * compras, que el panel informa aparte en `sinProveedor`. De ahi la identidad
 * `paginacion.total == proveedoresConCompras + (sinProveedor ? 1 : 0)`.
 *
 * Solo `tipo = compra`, como en HU-21 y HU-22: un ajuste positivo o la pata de
 * destino de una transferencia son entradas, pero no compras a un proveedor.
 *
 * Agrupa por `pr.id` despues del left join —y no por `m.proveedor_id`— para
 * espejar exactamente al panel, que es lo que hace que los numeros cierren.
 */
async function detalleDeCompras(comercioId, ventana, filtros) {
  const { rows } = await db.execute(sql`
    with compras as (
      select pr.id as id,
             pr.nombre as nombre,
             pr.activo as activo,
             count(*) as compras,
             coalesce(sum(m.cantidad), 0) as unidades,
             max(m.fecha) as ultima
      from ${movimiento} m
      -- Sin filtrar por proveedor.activo: a un proveedor dado de baja se le
      -- compro igual, igual que en HU-21 y en el panel.
      left join ${proveedor} pr on pr.id = m.proveedor_id
      where ${delLibro(comercioId, "compra", ventana)}
      group by pr.id
    )
    select
      (
        select json_build_object(
          'compras', coalesce(sum(c.compras), 0),
          'unidades', coalesce(sum(c.unidades), 0),
          -- Excluye el grupo sin proveedor, igual que resumirCompras.
          'proveedoresConCompras', count(*) filter (where c.id is not null),
          'sinProveedor', (
            select json_build_object(
              'compras', sp.compras,
              'unidades', sp.unidades
            )
            from compras sp
            where sp.id is null
          )
        )
        from compras c
      ) as total,

      (select count(*) from compras) as filas,

      (
        select coalesce(
          json_agg(f order by f.unidades desc, f.nombre, f.id),
          '[]'::json
        )
        from (
          select c.id,
                 c.nombre,
                 c.activo,
                 c.compras,
                 c.unidades,
                 -- Mismo formato que el panel (ISO_UTC, importado y no
                 -- copiado): si los dos endpoints formatearan distinto, el
                 -- Frontend necesitaria dos parsers.
                 ${ISO_UTC("c.ultima")} as "ultimaCompra"
          from compras c
          -- El grupo sin proveedor tiene nombre e id nulos, que Postgres
          -- ordena al final: su lugar es estable igual.
          order by c.unidades desc, c.nombre, c.id
          limit ${filtros.limite}
          offset ${(filtros.pagina - 1) * filtros.limite}
        ) f
      ) as items
  `);

  const fila = rows[0];
  const { sinProveedor, ...numeros } = fila.total;

  return {
    total: {
      ...totalesSeguros(numeros),
      sinProveedor: sinProveedor ?? null,
      montos: null,
    },
    filas: entero(fila.filas, "paginacion.total"),
    items: fila.items.map((item) => ({
      // `null` y no un objeto con campos vacios: son las compras que no tienen
      // proveedor cargado, no un proveedor llamado "sin nombre".
      proveedor:
        item.id === null
          ? null
          : { id: item.id, nombre: item.nombre, activo: item.activo },
      compras: item.compras,
      unidades: item.unidades,
      ultimaCompra: item.ultimaCompra,
    })),
  };
}

/**
 * Las tres condiciones de los cubos de `stock`, calcadas del panel.
 *
 * Son EXCLUYENTES y suman `productos`. "Bajo umbral" es "queda algo, pero en o
 * por debajo del umbral" (el criterio de la alerta de HU-17) y un umbral en 0
 * es "sin umbral". `normal` es el complemento de las otras dos, escrito como
 * tal para que no pueda despegarse de ellas.
 */
const CUBO_SIN_STOCK = sql`sa.total <= 0`;
const CUBO_BAJO_UMBRAL = sql`sa.total > 0 and sa.umbral > 0 and sa.total <= sa.umbral`;
const CUBO_NORMAL = sql`sa.total > 0 and (sa.umbral <= 0 or sa.total > sa.umbral)`;

/**
 * El detalle de `stock`: qué productos hay en cada cubo, HOY.
 *
 * `alcance: "actual"`, como el bloque del panel: sale de la tabla `stock`, que
 * es la cache del saldo actual y no guarda su propia historia, asi que el
 * periodo no lo mueve.
 *
 * ---------------------------------------------------------------------------
 * CON UNA EXCEPCION, Y ES DEL PANEL, NO DE ACA: `productosSinVentas`.
 *
 * Ese numero vive en el bloque `stock` pero SI sigue al periodo: el panel lo
 * calcula como "con stock, que ya existia al empezar la ventana, y sin ninguna
 * venta en ella". Por eso este detalle acepta los parametros de periodo y los
 * usa SOLO para el filtro `sinVentas`; los cubos y el eje de ubicacion no se
 * mueven. Va dicho en el contrato y en Swagger en vez de resolverse en
 * silencio.
 * ---------------------------------------------------------------------------
 *
 * El CTE `ventas` esta siempre, no solo con `sinVentas=true`: hace falta para
 * `total.productosSinVentas`, que es uno de los seis numeros del panel y viaja
 * siempre.
 */
async function detalleDeStock(comercioId, ventana, filtros) {
  const desdeIso = ventana.desde.toISOString();
  const { ubicacionId } = filtros;

  /** Las columnas de un producto con su saldo, iguales en las dos fuentes. */
  const columnasDeSaldo = sql`
    p.id,
    p.nombre,
    p.categoria,
    p.unidad_medida as "unidadMedida",
    p.activo,
    p.umbral_minimo as umbral,
    p.created_at
  `;

  // Dos fuentes: `saldos` es el comercio entero y sostiene `total` (los seis
  // numeros del panel, que no dependen de los filtros); `en_ubicacion` es el
  // saldo acotado a una ubicacion y sale solo cuando se filtro por una, para
  // no dejar en la sentencia un CTE que no puede devolver nada.
  const fuenteDeFilas = ubicacionId ? sql`en_ubicacion` : sql`saldos`;

  /**
   * De donde sale el `cantidad` de cada fila.
   *
   * `sa.total` es SIEMPRE el saldo global del producto, y es el que manda en el
   * umbral y en el cubo de estado, porque el umbral es una propiedad del
   * producto y no de una ubicacion. `sa.local` es el saldo en la ubicacion
   * pedida, y es lo que se muestra cuando se filtro por una.
   *
   * Sin esta separacion, un producto con 60 en Principal y 40 en Deposito y un
   * umbral de 50 es `normal` en el panel pero saldria `bajoUmbral` al filtrar
   * el Deposito: un numero que no significa nada.
   */
  const columnaCantidad = ubicacionId ? sql`sa.local` : sql`sa.total`;

  const cteEnUbicacion = ubicacionId
    ? sql`,
    en_ubicacion as (
      -- Se arma sobre saldos y no sobre producto para heredar el saldo
      -- global y el mismo recorte de productos activos.
      select sa.*, s.cantidad as local
      from saldos sa
      -- inner join: solo los productos que TIENEN fila de stock en esa
      -- ubicacion. Incluye los que quedaron en 0 —la fila no se borra al
      -- vender todo—, y tiene que incluirlos: el unidades de porUbicacion
      -- en el panel los suma, asi que dejarlos afuera haria que la suma del
      -- desglose no cerrara contra el panel.
      --
      -- Sin agregar: stock_producto_ubicacion_uidx garantiza una sola fila
      -- por (producto, ubicacion), asi que no hay nada que sumar.
      join ${stock} s
        on s.producto_id = sa.id
        and s.comercio_id = ${comercioId}
        and s.ubicacion_id = ${ubicacionId}
    )`
    : sql``;

  // Los numeros de la ubicacion pedida, para que `porUbicacion[]` del panel
  // tenga contra que reconciliar. Sin filtro no viaja, en vez de mandar un
  // campo en `null` que nunca se puede usar.
  const selectDeUbicacion = ubicacionId
    ? sql`,
      (
        select json_build_object(
          'id', ub.id,
          'nombre', ub.nombre,
          -- Las dos expresiones EXACTAS del porUbicacion del panel, con su
          -- asimetria incluida: unidades suma todos los productos activos
          -- con fila ahi, pero productos cuenta solo los que tienen saldo
          -- positivo. Espejarla es lo que hace que los numeros cierren; si
          -- unificara el criterio, el detalle contradiria al panel.
          'unidades', (select coalesce(sum(eu.local), 0) from en_ubicacion eu),
          'productos', (select count(*) from en_ubicacion eu where eu.local > 0)
        )
        from ${ubicacion} ub
        -- Por comercio_id tambien: una ubicacion de otro comercio no
        -- devuelve nada, no un 403 que confirmaria que existe.
        where ub.id = ${ubicacionId} and ub.comercio_id = ${comercioId}
      ) as ubicacion`
    : sql``;

  const condiciones = [];

  if (filtros.estado === "sinStock") {
    condiciones.push(CUBO_SIN_STOCK);
  } else if (filtros.estado === "bajoUmbral") {
    condiciones.push(CUBO_BAJO_UMBRAL);
  } else if (filtros.estado === "normal") {
    condiciones.push(CUBO_NORMAL);
  }

  if (filtros.sinVentas) {
    // El mismo predicado que `productosSinVentas` del panel, incluido el
    // recorte por `created_at`: un producto dado de alta DENTRO de la ventana
    // no cuenta como "no se vendio", porque no tuvo toda la ventana para
    // venderse.
    condiciones.push(sql`
      sa.total > 0
        and sa.created_at <= ${desdeIso}::timestamp
        and not exists (
          select 1 from ventas v where v.producto_id = sa.id
        )
    `);
  }

  const donde =
    condiciones.length > 0
      ? sql`where ${sql.join(condiciones, sql` and `)}`
      : sql``;

  const { rows } = await db.execute(sql`
    with ventas as (
      select distinct m.producto_id
      from ${movimiento} m
      where ${delLibro(comercioId, "venta", ventana)}
    ),
    saldos as (
      select ${columnasDeSaldo},
             coalesce(sum(s.cantidad), 0) as total
      from ${producto} p
      left join ${stock} s
        on s.producto_id = p.id and s.comercio_id = ${comercioId}
      -- Solo productos ACTIVOS, como el bloque del panel. Y sin acotar por
      -- fecha: esto es el estado de ahora.
      where p.comercio_id = ${comercioId} and p.activo
      group by p.id
    )${cteEnUbicacion}
    select
      (
        select json_build_object(
          'productos', count(*),
          'unidades', coalesce(sum(sa.total), 0),
          'sinStock', count(*) filter (where ${CUBO_SIN_STOCK}),
          'bajoUmbral', count(*) filter (where ${CUBO_BAJO_UMBRAL}),
          'normal', count(*) filter (where ${CUBO_NORMAL}),
          'productosSinVentas', count(*) filter (
            where sa.total > 0
              and sa.created_at <= ${desdeIso}::timestamp
              and not exists (
                select 1 from ventas v where v.producto_id = sa.id
              )
          )
        )
        from saldos sa
      ) as total,

      (select count(*) from ${fuenteDeFilas} sa ${donde}) as filas,

      (
        select coalesce(
          json_agg(f order by f.cantidad, f.nombre, f.id),
          '[]'::json
        )
        from (
          select sa.id,
                 sa.nombre,
                 sa.categoria,
                 sa."unidadMedida",
                 sa.activo,
                 ${columnaCantidad} as cantidad,
                 sa.umbral,
                 -- El cubo sale del saldo GLOBAL (sa.total), tambien cuando se
                 -- filtro por ubicacion: el umbral es del producto, no del
                 -- estante. Ver el comentario de columnaCantidad.
                 case
                   when ${CUBO_SIN_STOCK} then 'sinStock'
                   when ${CUBO_BAJO_UMBRAL} then 'bajoUmbral'
                   else 'normal'
                 end as estado
          from ${fuenteDeFilas} sa
          ${donde}
          -- Cantidad ascendente: lo que esta por faltar primero, que es la
          -- lectura operativa de un cubo. Desempata por nombre e id para que
          -- ninguna fila se repita o se saltee entre paginas (HU-21).
          order by ${columnaCantidad}, sa.nombre, sa.id
          limit ${filtros.limite}
          offset ${(filtros.pagina - 1) * filtros.limite}
        ) f
      ) as items${selectDeUbicacion}
  `);

  const fila = rows[0];

  return {
    total: {
      ...totalesSeguros(fila.total),
      // Solo cuando se filtro por ubicacion: es el numero contra el que
      // reconcilia `porUbicacion[]` del panel. Sin filtro no existe, en vez de
      // viajar en `null` como un campo que nunca se puede usar.
      ...(ubicacionId ? { ubicacion: fila.ubicacion } : {}),
    },
    filas: entero(fila.filas, "paginacion.total"),
    items: fila.items.map((item) => ({
      producto: {
        id: item.id,
        nombre: item.nombre,
        categoria: item.categoria,
        unidadMedida: item.unidadMedida,
        activo: item.activo,
      },
      cantidad: item.cantidad,
      umbral: item.umbral,
      estado: item.estado,
    })),
  };
}

const POR_INDICADOR = {
  stock: detalleDeStock,
  rotacion: detalleDeRotacion,
  comprasPorProveedor: detalleDeCompras,
};

/**
 * El detalle de un KPI, paginado y acotado al periodo.
 *
 * Valida con `validarParametrosKpis` y arma la ventana con `ventanaDeKpis`
 * (HU-23), que es el punto de extension del modulo: de ahi para abajo hay una
 * sola forma de periodo, la misma que el panel. No hay una segunda validacion
 * de fechas aca a proposito.
 *
 * Sin transaccion: es UNA sola sentencia de lectura, que ya ve un unico
 * snapshot. Envolverla daria la ilusion de un invariante que no hay que
 * sostener (el mismo argumento de `historialDeCompras` y de `obtenerKpis`).
 *
 * `total` son siempre los numeros del KPI completo para el periodo,
 * INDEPENDIENTES de los filtros, para que reconcilien contra el bloque del
 * panel; `paginacion.total` es la cantidad de filas del conjunto ya filtrado,
 * para que reconcilie contra el contador que el usuario clickeo.
 */
export async function detalleDeIndicador(comercioId, indicadorCrudo, query = {}) {
  const filtros = validarFiltrosDetalle(indicadorCrudo, query);
  const ventana = ventanaDeKpis(validarParametrosKpis(query));

  const { total, items, filas } = await POR_INDICADOR[filtros.indicador](
    comercioId,
    ventana,
    filtros,
  );

  return {
    indicador: filtros.indicador,
    // El instante de ESTE calculo. Dos respuestas con el mismo `generadoEn`
    // son la misma foto; si el del detalle es posterior al del panel, el
    // cliente sabe que esta comparando dos fotos distintas.
    generadoEn: new Date(),
    periodo: {
      dias: ventana.dias,
      desde: ventana.desde,
      hasta: ventana.hasta,
      zonaHoraria: ventana.zonaHoraria,
    },
    alcance:
      filtros.indicador === "stock" ? ALCANCE_STOCK_ACTUAL : ALCANCE_PERIODO,
    total,
    items,
    paginacion: {
      pagina: filtros.pagina,
      limite: filtros.limite,
      total: filas,
      totalPaginas: Math.ceil(filas / filtros.limite),
    },
  };
}
