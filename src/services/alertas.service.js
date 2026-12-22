import { and, eq, sql } from "drizzle-orm";
import { alerta, producto, stock } from "../db/schema.js";

/**
 * Alertas de reposicion (HU-17).
 *
 * Una alerta nace y se cierra DENTRO de la misma transaccion que actualiza
 * `stock`: `aplicarMovimiento` (movimientos.service.js) llama a
 * `evaluarAlertaDeStock` con su propio `tx` como ultimo paso, y
 * `actualizarUmbral` (productos.service.js) hace lo mismo. No hay transaccion
 * propia, ni job, ni listener: si la evaluacion falla, el movimiento que la
 * origino se revierte con ella, que es exactamente lo que tiene que pasar —una
 * alerta que no se pudo escribir no puede quedar como un faltante invisible.
 *
 * El `comercioId` llega primero y sale siempre de la sesion, nunca del body.
 *
 * El listado que consume el dashboard esta en alertasActivas.service.js, y no
 * aca, para no armar un ciclo de imports: `movimientos.service.js` importa
 * este modulo, y el listado necesita los lectores de paginacion de
 * `movimientos.service.js`.
 *
 * ---------------------------------------------------------------------------
 * LIMITACION CONOCIDA: las alertas se evaluan cuando pasa algo, no en segundo
 * plano.
 *
 * Los dos disparadores son mover stock y cambiar el umbral. Un producto creado
 * con stock inicial 0 y umbral configurado no entra por ninguno de los dos
 * —`crearProducto` solo llama a `aplicarMovimiento` cuando el stock inicial es
 * mayor que 0— y no genera alerta hasta su primer movimiento o hasta que se le
 * vuelva a tocar el umbral. No se fuerza un movimiento de 0 unidades para
 * taparlo: ensuciaria el libro de HU-13, que es la fuente de verdad del
 * inventario.
 * ---------------------------------------------------------------------------
 */

/**
 * Si un producto esta en situacion de reponer.
 *
 * Pura, sin base, para testearla sola. Es LA definicion de la HU y la unica
 * que se compara contra el umbral en todo el flujo.
 *
 * `<=` y no `<`: el criterio de aceptacion dice "los productos que alcanzaron
 * su umbral minimo", y alcanzar es llegar, no pasar. Quedar justo en el umbral
 * ya es tener que reponer. Es tambien el criterio que ya usaban
 * `productosParaReponer` (asistente.consultas.service.js) y el push de HU-18,
 * y que el dashboard tiene que compartir para no decir una cosa distinta sobre
 * el mismo producto.
 *
 * Umbral 0 es "sin umbral configurado" (HU-16), no "avisame cuando me quede
 * sin nada": ahi no se alerta nunca, aunque el stock sea 0.
 */
export function hayQueReponer({ enStock, umbralMinimo }) {
  return umbralMinimo > 0 && enStock <= umbralMinimo;
}

/**
 * Stock total del comercio y umbral de un producto, dentro de la transaccion,
 * tomando el candado de la fila de `producto`.
 *
 * Suma todas las ubicaciones y no mira la fila de `stock` que se acaba de
 * tocar: tener el umbral cubierto entre el deposito y el salon significa que no
 * hay que comprar, aunque en el salon no quede nada. Mover entre ubicaciones es
 * otro problema y lo resuelve la transferencia de HU-12. Mismo criterio que
 * `productosParaReponer`.
 *
 * Corre con el `tx` y no con `db`, asi que ve la escritura de stock que esa
 * misma transaccion acaba de hacer y todavia no commiteo.
 *
 * EL CANDADO SOBRE `producto` ES LO QUE SERIALIZA LAS EVALUACIONES.
 *
 * El FOR UPDATE de `aplicarMovimiento` bloquea la fila de `stock`, que es por
 * `(producto, ubicacion)`: dos movimientos del mismo producto en ubicaciones
 * distintas no se cruzan ahi. Sin este candado, una salida que abre la alerta
 * y una entrada que la tendria que cerrar corren a la par, y la entrada no ve
 * la fila que la salida acaba de insertar y todavia no commiteo: su
 * `UPDATE ... WHERE estado = 'activa'` no matchea nada, no se bloquea contra
 * nada, y la alerta queda activa para siempre aunque el stock haya vuelto a
 * estar por encima del umbral. El panel mostraria un faltante que no existe
 * hasta el proximo movimiento de ese producto. El indice unico parcial no
 * cubre este caso: protege de dos alertas, no de una que no se cierra.
 *
 * Con el candado, la segunda transaccion espera a que la primera commitee y
 * recien ahi lee el total, que ya es el definitivo.
 *
 * EL CANDADO Y LA LECTURA VAN EN DOS CONSULTAS, Y EN ESE ORDEN.
 *
 * En READ COMMITTED (el nivel por defecto) cada consulta ve una foto de la
 * base sacada cuando EMPIEZA. Si el candado y la suma van en la misma
 * consulta, la que espera el candado suma igual con la foto de antes de
 * esperar: no ve el stock que la otra transaccion acaba de commitear, y decide
 * con un total viejo. Paso de verdad (tests/alertas.test.js, "Concurrencia"):
 * una venta y una compra a la vez en ubicaciones distintas dejaban una alerta
 * activa con el stock ya por encima del umbral. Tomando el candado primero y
 * leyendo despues, la lectura es una consulta nueva, con una foto sacada
 * cuando la otra transaccion ya termino.
 *
 * `FOR NO KEY UPDATE` Y NO `FOR UPDATE`, A PROPOSITO.
 *
 * Insertar un movimiento verifica su FK hacia `producto`, y para eso Postgres
 * toma un `FOR KEY SHARE` sobre la fila del producto ("que nadie lo borre ni
 * le cambie el id mientras tanto") hasta el fin de la transaccion. `FOR UPDATE`
 * choca con ese candado; `FOR NO KEY UPDATE` no, pero si choca consigo mismo,
 * que es lo unico que hace falta para serializar las evaluaciones. Con
 * `FOR UPDATE` habia deadlock (40P01, que sale como 500):
 *
 * - Dos ventas del mismo producto desde ubicaciones distintas: cada una
 *   inserta su movimiento (KEY SHARE) y despues pide el candado del producto,
 *   que choca con el KEY SHARE de la otra. Cada una espera a la otra.
 * - Un cambio de umbral (`actualizarUmbral`) a la par de un movimiento: el
 *   UPDATE de `producto` ya tiene un NO KEY UPDATE, al llegar aca lo quiere
 *   subir a FOR UPDATE y espera el KEY SHARE del movimiento, que a su vez
 *   espera el UPDATE.
 *
 * Nada en el repo cambia ni borra el id de un producto (la baja de HU-9 es
 * logica), asi que el candado mas fuerte no protegia de nada.
 *
 * Dos detalles de las consultas:
 *
 * - El candado es solo sobre `producto`, sin join. Un join con `stock`
 *   bloquearia tambien sus filas, y ahi si habria deadlock: los movimientos
 *   toman `stock` y despues `producto`, mientras que `actualizarUmbral` toma
 *   `producto` primero. Tomando siempre `stock` y despues `producto`, el orden
 *   es global y no hay inversion posible.
 * - La suma es una subconsulta armada con el query builder y no con un `sql` a
 *   mano: en un template, Drizzle emite las columnas SIN calificar, asi que
 *   `${stock.productoId} = ${producto.id}` sale como
 *   `"producto_id" = "id"` y adentro del subselect las dos resuelven contra
 *   `stock`. La correlacion con el producto de afuera se pierde, la suma da
 *   siempre 0 y toda la logica queda al reves sin un solo error.
 *
 * Un producto inactivo (borrado logico de HU-9) devuelve `null`: no se le
 * generan alertas nuevas.
 */
async function leerSituacion(tx, comercioId, productoId) {
  const delComercioYActivo = and(
    eq(producto.id, productoId),
    eq(producto.comercioId, comercioId),
    eq(producto.activo, true),
  );

  // 1. El candado. Si otra transaccion esta evaluando este producto, espera
  //    aca a que termine.
  const [bloqueado] = await tx
    .select({ id: producto.id })
    .from(producto)
    .where(delComercioYActivo)
    .for("no key update")
    .limit(1);

  if (!bloqueado) {
    return null;
  }

  // 2. La lectura, en una consulta nueva: ve lo que la otra commiteo mientras
  //    esta esperaba.
  const totalEnStock = tx
    .select({ total: sql`coalesce(sum(${stock.cantidad}), 0)` })
    .from(stock)
    .where(
      and(
        eq(stock.productoId, producto.id),
        eq(stock.comercioId, comercioId),
      ),
    );

  const [fila] = await tx
    .select({
      nombre: producto.nombre,
      umbralMinimo: producto.umbralMinimo,
      enStock: sql`(${totalEnStock})`.mapWith(Number),
    })
    .from(producto)
    .where(delComercioYActivo)
    .limit(1);

  return fila ?? null;
}

/**
 * Abre o cierra la alerta de un producto segun como quedo su stock.
 *
 * Se llama al final de la transaccion que movio el stock (o que cambio el
 * umbral), con el `tx` de esa transaccion.
 *
 * Evalua ESTADO y no transicion ("venia de arriba y quedo abajo"), que es lo
 * que hacia el push de HU-18 antes de esta HU. La transicion tiene un agujero
 * que el stock por ubicacion hace alcanzable: umbral 10, stock 20 repartido
 * 10 y 10 entre dos ubicaciones, dos ventas de 5 a la vez. El FOR UPDATE de
 * `aplicarMovimiento` bloquea filas de `stock` DISTINTAS, asi que las dos
 * transacciones corren en paralelo y cada una ve un total de 15: ninguna
 * detecta el cruce. El total real queda en 10 y, como de ahi en adelante el
 * saldo previo ya esta por debajo, la condicion de transicion no vuelve a
 * dispararse nunca y ese producto no alerta mas. Mirando el estado, la alerta
 * aparece en el primer movimiento que termine debajo del umbral y el sistema
 * converge solo.
 *
 * El anti-duplicado no esta aca sino en `alerta_producto_activa_uidx`, el
 * indice unico parcial (ver db/schema.js). Un `select` previo seria un TOCTOU:
 * nada bloquea a dos transacciones concurrentes de leer las dos "no hay alerta
 * activa" e insertar las dos. `onConflictDoNothing` y no dejar que tire 23505
 * porque un error de unique aborta la transaccion ENTERA, y se llevaria puesto
 * un movimiento que es perfectamente valido.
 *
 * @returns {Promise<null | {
 *   nueva: boolean, resuelta: boolean, id: string | null, productoId: string,
 *   nombre: string, stockActual: number, umbralMinimo: number
 * }>} `null` si el producto no existe en el comercio o esta inactivo.
 *   `nueva: true` es el evento "este producto acaba de entrar en falta": es lo
 *   que mira el push de HU-18 para no avisar dos veces lo mismo, y de lo que se
 *   tiene que colgar cualquier otro consumidor futuro.
 */
export async function evaluarAlertaDeStock(
  tx,
  { comercioId, productoId, movimientoId = null },
) {
  const situacion = await leerSituacion(tx, comercioId, productoId);

  if (!situacion) {
    return null;
  }

  const comun = {
    productoId,
    nombre: situacion.nombre,
    stockActual: situacion.enStock,
    umbralMinimo: situacion.umbralMinimo,
  };

  if (hayQueReponer(situacion)) {
    const [creada] = await tx
      .insert(alerta)
      .values({
        comercioId,
        productoId,
        movimientoId,
        stockAlGenerar: situacion.enStock,
        umbralAlGenerar: situacion.umbralMinimo,
      })
      // El `where` repite el predicado del indice parcial, y no es opcional:
      // sin el, Postgres no sabe que indice usar para inferir el conflicto y
      // tira "there is no unique or exclusion constraint matching the ON
      // CONFLICT specification". En `onConflictDoNothing` la clave es `where`
      // (`targetWhere` solo existe en `onConflictDoUpdate`), y lo que emite es
      // justo la clausula de inferencia: `(producto_id) where ... do nothing`.
      .onConflictDoNothing({
        target: alerta.productoId,
        where: eq(alerta.estado, "activa"),
      })
      .returning({ id: alerta.id });

    // Sin fila devuelta el indice freno el insert: ya habia una activa, asi
    // que el producto sigue en falta pero no es una novedad y no se vuelve a
    // notificar. No se relee cual es: nadie necesita su id.
    return { ...comun, nueva: Boolean(creada), resuelta: false, id: creada?.id ?? null };
  }

  // Volvio a estar por encima del umbral (o le sacaron el umbral): se cierra
  // la que hubiera activa. La fila no se borra —data-model.md pide el ciclo
  // activa -> resuelta— y el indice parcial deja que el producto vuelva a
  // alertar mas adelante, porque solo exige unicidad entre las activas.
  const [cerrada] = await tx
    .update(alerta)
    .set({ estado: "resuelta", resueltaEn: new Date() })
    .where(
      and(
        eq(alerta.comercioId, comercioId),
        eq(alerta.productoId, productoId),
        eq(alerta.estado, "activa"),
      ),
    )
    .returning({ id: alerta.id });

  return { ...comun, nueva: false, resuelta: Boolean(cerrada), id: cerrada?.id ?? null };
}
