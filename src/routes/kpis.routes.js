import { Router } from "express";
import * as controller from "../controllers/kpis.controller.js";
import {
  requireAuth,
  requirePermission,
} from "../middlewares/auth.middleware.js";

const router = Router();

// Todo lo de acá exige sesión. `requireAuth` deja el `comercioId` en `req`,
// que es lo que hace que cada comercio vea solo sus indicadores.
router.use(requireAuth);

/**
 * @openapi
 * /api/kpis:
 *   get:
 *     summary: KPIs principales del dashboard, filtrables por período (HU-22, HU-23)
 *     description: >
 *       Estado del stock, rotación de productos y compras por proveedor, en
 *       una sola respuesta para que el dashboard cargue con un único pedido.
 *
 *
 *       **Período (HU-23).** Dos formas de pedirlo, y son EXCLUYENTES
 *       (mandar las dos da 400):
 *
 *
 *       1. `dias` — la ventana móvil que termina hoy. Es el default.
 *
 *       2. `desde` + `hasta` — un rango absoluto, con los DOS extremos
 *       INCLUSIVE. Ambos o ninguno. Es la misma convención que
 *       `GET /api/reportes` (HU-25), así que el cliente usa un solo helper de
 *       rango para los dos endpoints.
 *
 *
 *       Los presets de día, semana y mes los resuelve el Frontend a instantes
 *       concretos; el backend no los conoce. Las fechas van en ISO 8601 con
 *       zona explícita, porque dónde empieza y termina "el día" lo sabe el
 *       cliente.
 *
 *
 *       **`stock` NO sigue al período.** `rotacion` y `comprasPorProveedor` se
 *       recalculan sobre el período, pero `stock` es siempre el estado de
 *       AHORA, y lo dice en `stock.alcance`. El motivo es que la tabla `stock`
 *       es la caché del saldo actual y no guarda su propia historia: un stock
 *       histórico habría que reconstruirlo recorriendo el libro entero y no
 *       entraría en los 2 s de RNF2. Lo mismo arrastra `diasDeCobertura`, que
 *       cruza el stock de hoy con el ritmo de venta del período.
 *
 *
 *       Los días de la serie `porDia` y los del conteo de `periodo.dias` se
 *       cortan en la hora de Argentina (`periodo.zonaHoraria`), no en UTC.
 *
 *
 *       **Sin montos.** El modelo no guarda precios ni costos (la misma
 *       limitación que el historial de compras de HU-21), así que los
 *       indicadores son de volumen: unidades y cantidad de operaciones. Los
 *       campos `montos` vienen en `null` a propósito.
 *
 *
 *       **Tiempo real y RNF2 (menos de 2 s).** Cada bloque es una consulta
 *       agregada sobre índices, y el resultado se guarda en una caché por
 *       comercio Y período que se descarta sola en cuanto cambia el stock, un
 *       producto, un proveedor o una ubicación: una venta recién registrada
 *       aparece en la próxima carga. `generadoEn` dice cuándo se calcularon los
 *       números, así que dos respuestas con el mismo `generadoEn` son la misma
 *       foto.
 *       No hay websocket: el cliente refresca (al volver a la pestaña, o cada
 *       30–60 s).
 *     tags: [KPIs]
 *     parameters:
 *       - in: query
 *         name: dias
 *         schema: { type: integer, minimum: 1, default: 30, maximum: 90 }
 *         description: Días de la ventana móvil de rotación y compras, hoy incluido. Si se pide más del máximo, se recorta a 90. Excluyente con desde/hasta.
 *       - in: query
 *         name: desde
 *         schema:
 *           type: string
 *           format: date-time
 *           example: "2026-03-01T00:00:00.000-03:00"
 *         description: >
 *           Primer instante del período, INCLUSIVE. ISO 8601 con zona
 *           explícita (`Z` u offset); sin zona es 400. Va junto con `hasta` y
 *           es excluyente con `dias`.
 *       - in: query
 *         name: hasta
 *         schema:
 *           type: string
 *           format: date-time
 *           example: "2026-03-31T23:59:59.000-03:00"
 *         description: >
 *           Último instante del período, INCLUSIVE. El rango no puede abarcar
 *           más de 366 días calendario; si se pasa, es 400 y no se recorta.
 *     responses:
 *       200:
 *         description: Los KPIs del comercio
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 generadoEn: { type: string, format: date-time }
 *                 periodo:
 *                   type: object
 *                   properties:
 *                     dias:
 *                       type: integer
 *                       example: 30
 *                       description: "Días calendario que abarca el período. Con un rango, los días locales que tocan desde y hasta, los dos incluidos."
 *                     desde:
 *                       type: string
 *                       format: date-time
 *                       description: "Con `dias`, el inicio del primer día de la ventana. Con un rango, el `desde` que mandó el cliente, tal cual."
 *                     hasta:
 *                       type: string
 *                       format: date-time
 *                       description: "Con `dias`, el instante del pedido. Con un rango, el `hasta` que mandó el cliente, tal cual."
 *                     zonaHoraria: { type: string, example: America/Argentina/Buenos_Aires }
 *                 stock:
 *                   type: object
 *                   description: >
 *                     Estado actual de los productos activos. `sinStock`,
 *                     `bajoUmbral` y `normal` son excluyentes y suman
 *                     `productos`. Bajo umbral es "queda algo, pero en o por
 *                     debajo del umbral" (el criterio de HU-17); un umbral en 0
 *                     es "sin umbral" y nunca cuenta.
 *                   properties:
 *                     alcance:
 *                       type: string
 *                       enum: [actual]
 *                       example: actual
 *                       description: "Siempre `actual`: este bloque es el estado de ahora y el período no lo mueve. Rotularlo en pantalla."
 *                     productos: { type: integer, example: 42 }
 *                     unidades: { type: integer, example: 1830, description: "Unidades en stock sumando todas las ubicaciones" }
 *                     sinStock: { type: integer, example: 3 }
 *                     bajoUmbral: { type: integer, example: 5 }
 *                     normal: { type: integer, example: 34 }
 *                     productosSinVentas:
 *                       type: integer
 *                       example: 7
 *                       description: "Con stock y sin ninguna venta en la ventana. No cuenta los dados de alta dentro de la ventana."
 *                     porUbicacion:
 *                       type: array
 *                       description: Todas las ubicaciones del comercio, por nombre; las vacías vienen con 0.
 *                       items:
 *                         type: object
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           nombre: { type: string, example: Depósito }
 *                           unidades: { type: integer, example: 900 }
 *                           productos: { type: integer, example: 20, description: "Productos con existencias en esa ubicación" }
 *                 rotacion:
 *                   type: object
 *                   properties:
 *                     ventas: { type: integer, example: 120, description: "Movimientos de venta en la ventana" }
 *                     unidadesVendidas: { type: integer, example: 340 }
 *                     productosSinVentas: { type: integer, example: 7 }
 *                     masVendidos:
 *                       type: array
 *                       description: Hasta 5, por unidades vendidas. Incluye productos dados de baja (`producto.activo`).
 *                       items:
 *                         type: object
 *                         properties:
 *                           producto:
 *                             type: object
 *                             properties:
 *                               id: { type: string, format: uuid }
 *                               nombre: { type: string, example: Yerba 1 kg }
 *                               categoria: { type: string, example: Almacén }
 *                               unidadMedida: { type: string, example: unidad }
 *                               activo: { type: boolean }
 *                           ventas: { type: integer, example: 18 }
 *                           unidadesVendidas: { type: integer, example: 45 }
 *                           stockActual: { type: integer, example: 12 }
 *                           diasDeCobertura:
 *                             type: integer
 *                             nullable: true
 *                             example: 8
 *                             description: "Para cuántos días alcanza el stock al ritmo de venta de la ventana, redondeado para abajo"
 *                     porDia:
 *                       type: array
 *                       description: Un elemento por día de la ventana, del más viejo al de hoy, con 0 en los días sin ventas.
 *                       items:
 *                         type: object
 *                         properties:
 *                           fecha: { type: string, format: date, example: "2026-11-22" }
 *                           ventas: { type: integer, example: 4 }
 *                           unidades: { type: integer, example: 11 }
 *                     montos: { type: object, nullable: true, example: null }
 *                 comprasPorProveedor:
 *                   type: object
 *                   description: >
 *                     Solo movimientos de tipo `compra` de la ventana. Los
 *                     totales son de TODAS las compras, también las que no
 *                     entran en `proveedores` (van en `otros`) y las que no
 *                     tienen proveedor (`sinProveedor`).
 *                   properties:
 *                     compras: { type: integer, example: 14 }
 *                     unidades: { type: integer, example: 600 }
 *                     proveedoresConCompras: { type: integer, example: 4 }
 *                     proveedores:
 *                       type: array
 *                       description: Hasta 8, por unidades compradas. Incluye proveedores dados de baja (`proveedor.activo`).
 *                       items:
 *                         type: object
 *                         properties:
 *                           proveedor:
 *                             type: object
 *                             properties:
 *                               id: { type: string, format: uuid }
 *                               nombre: { type: string, example: Distribuidora Sur }
 *                               activo: { type: boolean }
 *                           compras: { type: integer, example: 6 }
 *                           unidades: { type: integer, example: 240 }
 *                           ultimaCompra: { type: string, format: date-time }
 *                     otros:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         proveedores: { type: integer }
 *                         compras: { type: integer }
 *                         unidades: { type: integer }
 *                     sinProveedor:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         compras: { type: integer }
 *                         unidades: { type: integer }
 *                     montos: { type: object, nullable: true, example: null }
 *       400:
 *         description: >
 *           `dias` no es un entero positivo; o se mandó `dias` junto con
 *           `desde`/`hasta`; o falta uno de los dos extremos del rango; o una
 *           fecha no es ISO 8601 con zona; o `desde` es posterior a `hasta`; o
 *           el rango abarca más de 366 días.
 *       401:
 *         description: No hay sesión activa
 *       403:
 *         description: El rol no puede ver los KPIs (el empleado no los ve)
 */
router.get("/", requirePermission({ kpi: ["read"] }), controller.obtener);

/**
 * @openapi
 * /api/kpis/{indicador}/detalle:
 *   get:
 *     summary: Detalle desglosado de un KPI (HU-24)
 *     description: >
 *       Las filas que componen un indicador del dashboard, paginadas. Es el
 *       "ampliar un KPI para ver qué lo compone" de la historia.
 *
 *
 *       **El `indicador` de la ruta es la clave del bloque en
 *       `GET /api/kpis`**, así que el cliente mapea bloque a drill-down sin
 *       tabla de traducción. Cada uno desglosa una entidad distinta, porque no
 *       se componen igual:
 *
 *
 *       - `stock` lista PRODUCTOS con su saldo de hoy y su cubo de estado.
 *
 *       - `rotacion` lista PRODUCTOS vendidos en el período.
 *
 *       - `comprasPorProveedor` lista PROVEEDORES a los que se compró en el
 *       período.
 *
 *
 *       **Es la vía para ver lo que el panel esconde.** `masVendidos` trae
 *       hasta 5 y `proveedores` hasta 8; lo que no entra se suma en `otros`.
 *       Acá viene el ranking completo, con el mismo orden, así que con
 *       `limite` mayor o igual al tope del panel la página 1 arranca con
 *       exactamente las filas que el panel mostró.
 *
 *
 *       **Período.** Mismos parámetros, defaults y topes que `GET /api/kpis`
 *       (HU-23), y la misma validación, no una copia. Si el detalle aceptara
 *       un período distinto al del panel mostraría otro recorte.
 *
 *
 *       **`stock` tiene `alcance` igual a `actual`** y el período NO lo mueve,
 *       con UNA excepción que viene del panel mismo: `productosSinVentas` sí
 *       sigue al período, así que el filtro `sinVentas` es el único eje de
 *       período de este indicador. Los cubos de estado y el eje de ubicación
 *       son siempre el estado de ahora.
 *
 *
 *       **`total` contra `paginacion.total`, y la diferencia importa.**
 *       `total` son los números del KPI completo para el período, SIN aplicar
 *       `estado`, `sinVentas` ni `ubicacionId`, para que reconcilien contra el
 *       bloque del panel. `paginacion.total` es la cantidad de filas del
 *       conjunto ya filtrado, para que reconcilie contra el contador que el
 *       usuario clickeó. Ojo: eso vale con UN filtro a la vez; combinando dos
 *       (por ejemplo `estado` con `ubicacionId`) el conjunto es más angosto que
 *       cualquier número del panel y no reconcilia con ninguno.
 *
 *
 *       **Coincidencia con el KPI (SCRUM-148).** Garantía absoluta: la suma de
 *       `items` recorriendo todas las páginas es igual a `total`, porque las
 *       filas y los totales salen de la misma sentencia y por lo tanto de la
 *       misma foto de la base. Contra el panel la garantía es condicional,
 *       vale salvo que una escritura caiga entre los dos pedidos.
 *       `generadoEn` dice de qué foto viene cada respuesta.
 *
 *
 *       **Sin montos.** El modelo no guarda precios ni costos (la misma
 *       limitación que HU-21 y HU-22), así que el desglose es de volumen. En
 *       `rotacion` y en `comprasPorProveedor`, `total.montos` viene en `null`
 *       a propósito, para no tener que adivinar si falta o si es cero. En
 *       `stock` el campo no viaja, igual que en el bloque `stock` del panel.
 *     tags: [KPIs]
 *     parameters:
 *       - in: path
 *         name: indicador
 *         required: true
 *         schema:
 *           type: string
 *           enum: [stock, rotacion, comprasPorProveedor]
 *         description: >
 *           Cuál de los tres bloques de `GET /api/kpis` se desglosa. Un valor
 *           fuera del enum es 400 y no 404, porque es un parámetro enumerado y
 *           no el id de un recurso que pueda existir o no.
 *       - in: query
 *         name: dias
 *         schema: { type: integer, minimum: 1, default: 30, maximum: 90 }
 *         description: "Días de la ventana móvil, hoy incluido. Si se pide más del máximo, se recorta a 90. Excluyente con desde/hasta."
 *       - in: query
 *         name: desde
 *         schema:
 *           type: string
 *           format: date-time
 *           example: "2026-03-01T00:00:00.000-03:00"
 *         description: >
 *           Primer instante del período, INCLUSIVE. ISO 8601 con zona
 *           explícita; sin zona es 400. Va junto con `hasta` y es excluyente
 *           con `dias`.
 *       - in: query
 *         name: hasta
 *         schema:
 *           type: string
 *           format: date-time
 *           example: "2026-03-31T23:59:59.000-03:00"
 *         description: >
 *           Último instante del período, INCLUSIVE. El rango no puede abarcar
 *           más de 366 días calendario; si se pasa, es 400 y no se recorta.
 *       - in: query
 *         name: pagina
 *         schema: { type: integer, minimum: 1, default: 1 }
 *         description: "Página, desde 1. Una página pasada del final es 200 con items vacío, no un error."
 *       - in: query
 *         name: limite
 *         schema: { type: integer, minimum: 1, default: 50, maximum: 200 }
 *         description: "Filas por página. Si se pide más del máximo, se recorta a 200 en silencio."
 *       - in: query
 *         name: estado
 *         schema:
 *           type: string
 *           enum: [sinStock, bajoUmbral, normal]
 *         description: >
 *           Solo en `stock`. Acota al cubo pedido; usado SOLO,
 *           `paginacion.total` es igual al contador del panel. Los tres cubos
 *           son excluyentes y suman `productos`, y se calculan sobre el saldo
 *           GLOBAL del producto, también si se filtra por ubicación (el umbral
 *           es del producto, no del estante). En otro indicador es 400.
 *       - in: query
 *         name: sinVentas
 *         schema: { type: string, enum: ["true"] }
 *         description: >
 *           Solo en `stock`. Acota a los productos con stock, que ya existían
 *           al empezar el período, y sin ninguna venta en él; usado SOLO,
 *           `paginacion.total` es igual a `productosSinVentas` del panel. Es
 *           el único filtro de este indicador que sigue al período, y es
 *           ortogonal a `estado`, no un cuarto cubo.
 *       - in: query
 *         name: ubicacionId
 *         schema: { type: string, format: uuid }
 *         description: >
 *           Solo en `stock`. Acota a los productos con fila de stock en esa
 *           ubicación, los que están en 0 incluidos, y agrega
 *           `total.ubicacion` para reconciliar contra `porUbicacion` del
 *           panel. Una ubicación de otro comercio no devuelve filas.
 *     responses:
 *       200:
 *         description: La página del desglose, el total del período y la paginación
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 indicador:
 *                   type: string
 *                   enum: [stock, rotacion, comprasPorProveedor]
 *                 generadoEn:
 *                   type: string
 *                   format: date-time
 *                   description: "Instante de este cálculo. Dos respuestas con el mismo valor son la misma foto de la base."
 *                 periodo:
 *                   type: object
 *                   properties:
 *                     dias: { type: integer, example: 30 }
 *                     desde: { type: string, format: date-time }
 *                     hasta: { type: string, format: date-time }
 *                     zonaHoraria: { type: string, example: America/Argentina/Buenos_Aires }
 *                 alcance:
 *                   type: string
 *                   enum: [actual, periodo]
 *                   description: "`actual` en stock, porque es el estado de ahora; `periodo` en los otros dos."
 *                 total:
 *                   type: object
 *                   description: >
 *                     Los números del KPI completo para el período, SIN los
 *                     filtros aplicados. Es lo que reconcilia contra el bloque
 *                     de `GET /api/kpis`. Los campos dependen del indicador.
 *                   properties:
 *                     productos: { type: integer, example: 42, description: "Solo en stock y en rotacion" }
 *                     unidades: { type: integer, example: 1830, description: "Solo en stock y en comprasPorProveedor" }
 *                     sinStock: { type: integer, example: 3, description: Solo en stock }
 *                     bajoUmbral: { type: integer, example: 5, description: Solo en stock }
 *                     normal: { type: integer, example: 34, description: Solo en stock }
 *                     productosSinVentas: { type: integer, example: 7, description: Solo en stock }
 *                     ubicacion:
 *                       type: object
 *                       description: Solo en stock y solo si se filtró por ubicacionId
 *                       properties:
 *                         id: { type: string, format: uuid }
 *                         nombre: { type: string, example: Depósito }
 *                         unidades: { type: integer, example: 900 }
 *                         productos: { type: integer, example: 20, description: "Cuenta solo los de saldo positivo, igual que el panel" }
 *                     ventas: { type: integer, example: 120, description: "Solo en rotacion: movimientos de venta del período" }
 *                     unidadesVendidas: { type: integer, example: 340, description: Solo en rotacion }
 *                     compras: { type: integer, example: 14, description: "Solo en comprasPorProveedor: movimientos de compra del período" }
 *                     proveedoresConCompras:
 *                       type: integer
 *                       example: 4
 *                       description: "Solo en comprasPorProveedor. No cuenta el grupo sin proveedor, igual que el panel."
 *                     sinProveedor:
 *                       type: object
 *                       nullable: true
 *                       description: "Solo en comprasPorProveedor. Las compras sin proveedor cargado; también vienen como una fila de items con proveedor en null."
 *                       properties:
 *                         compras: { type: integer }
 *                         unidades: { type: integer }
 *                     montos:
 *                       type: object
 *                       nullable: true
 *                       example: null
 *                       description: "Solo en rotacion y en comprasPorProveedor, y siempre null: el modelo no guarda precios ni costos. En stock el campo no viaja, igual que en el panel."
 *                 items:
 *                   type: array
 *                   description: >
 *                     La página. La forma de cada fila depende del indicador, y
 *                     es la misma que la fila equivalente del panel para que se
 *                     puedan comparar lado a lado.
 *                   items:
 *                     type: object
 *                     properties:
 *                       producto:
 *                         type: object
 *                         description: En stock y en rotacion
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           nombre: { type: string, example: Yerba 1 kg }
 *                           categoria: { type: string, example: Almacén }
 *                           unidadMedida: { type: string, example: unidad }
 *                           activo: { type: boolean }
 *                       cantidad: { type: integer, example: 12, description: "Solo en stock: saldo de hoy, o el de la ubicación si se filtró" }
 *                       umbral: { type: integer, example: 5, description: "Solo en stock. Un 0 es sin umbral." }
 *                       estado:
 *                         type: string
 *                         enum: [sinStock, bajoUmbral, normal]
 *                         description: Solo en stock
 *                       ventas: { type: integer, example: 18, description: Solo en rotacion }
 *                       unidadesVendidas: { type: integer, example: 45, description: Solo en rotacion }
 *                       stockActual: { type: integer, example: 12, description: "Solo en rotacion. De ahora, no del período." }
 *                       diasDeCobertura:
 *                         type: integer
 *                         nullable: true
 *                         example: 8
 *                         description: "Solo en rotacion. Para cuántos días alcanza el stock al ritmo de venta del período."
 *                       proveedor:
 *                         type: object
 *                         nullable: true
 *                         description: "Solo en comprasPorProveedor. En null son las compras sin proveedor cargado."
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           nombre: { type: string, example: Distribuidora Sur }
 *                           activo: { type: boolean }
 *                       compras: { type: integer, example: 6, description: Solo en comprasPorProveedor }
 *                       ultimaCompra:
 *                         type: string
 *                         format: date-time
 *                         description: Solo en comprasPorProveedor
 *                 paginacion:
 *                   type: object
 *                   description: "El total de acá es del conjunto FILTRADO, a diferencia de `total`."
 *                   properties:
 *                     pagina: { type: integer, example: 1 }
 *                     limite: { type: integer, example: 50 }
 *                     total: { type: integer, example: 134 }
 *                     totalPaginas: { type: integer, example: 3 }
 *       400:
 *         description: >
 *           El `indicador` no es uno de los tres; o `estado` no es uno de los
 *           cubos; o se mandó `estado`, `sinVentas` o `ubicacionId` en un
 *           indicador que no es `stock`; o `ubicacionId` no es un UUID; o
 *           `pagina`, `limite` o `dias` no son enteros mayores a 0; o alguno de
 *           los errores de período de `GET /api/kpis`, con el mismo mensaje.
 *       401:
 *         description: No hay sesión activa
 *       403:
 *         description: El rol no puede ver los KPIs (el empleado no los ve)
 */
router.get(
  "/:indicador/detalle",
  requirePermission({ kpi: ["read"] }),
  controller.obtenerDetalle,
);

export default router;
