import { db } from "../db/client.js";
import { ErrorDeNegocio, esUuid } from "../lib/errores.js";
import { evaluarAlertaDeStock } from "./alertas.service.js";
import {
  aplicarMovimiento,
  exigirProductoDelComercio,
  resolverUbicacion,
  validarDatosMovimiento,
} from "./movimientos.service.js";
import { exigirProveedorDelComercio } from "./proveedores.service.js";
import { programarAvisoDeReposicion } from "./push.service.js";

/**
 * Venta o compra de varios productos en una sola operacion (HU-34).
 *
 * Una operacion no es un tipo nuevo de movimiento: son N movimientos de los de
 * siempre, uno por renglon, aplicados en la misma transaccion. Igual que la
 * transferencia de HU-12, este modulo no reimplementa nada del libro: compone
 * las piezas de HU-13 (`validarDatosMovimiento`, `exigirProductoDelComercio`,
 * `resolverUbicacion`, `aplicarMovimiento`) y la evaluacion de alertas de
 * HU-17, y solo agrega lo que es propio de muchos renglones juntos: decir cual
 * fallo, el orden en que se toman los candados y evaluar la alerta una vez por
 * producto.
 *
 * `aplicarMovimiento` sigue siendo el unico lugar que escribe en `stock`.
 *
 * No hay un id que agrupe los renglones: la historia no lo pide y obligaria a
 * una migracion. En el historial (HU-14) una operacion se ve como sus
 * movimientos sueltos.
 *
 * Como en el resto del repo, `comercioId` y `usuarioId` vienen primero y salen
 * siempre de la sesion, nunca del body.
 */

/**
 * Solo venta y compra: la historia es de operaciones comerciales. Un ajuste o
 * una merma de varios productos exige un motivo por renglon (HU-15) y no es lo
 * que se pidio; la transferencia tiene su propio flujo en pares (HU-12).
 */
export const TIPOS_DE_OPERACION = ["venta", "compra"];

/**
 * Tope de renglones. Cada renglon son unas tres consultas dentro de la misma
 * transaccion, con las filas de stock bloqueadas mientras tanto: sin tope, un
 * body enorme tendria tomado el stock del comercio todo ese tiempo. 100 cubre
 * con margen una venta de mostrador o un remito.
 */
export const RENGLONES_MAXIMOS = 100;

/**
 * Le pone al error de negocio en que renglon paso, para que el manejador de
 * errores lo devuelva como `renglon` (posicion empezando en 0).
 *
 * Solo a los `ErrorDeNegocio`: cualquier otro es un 500 y no lleva nada mas
 * que el mensaje generico. Si ya tenia renglon no se pisa.
 */
function enRenglon(error, indice) {
  if (error instanceof ErrorDeNegocio && error.renglon === undefined) {
    error.renglon = indice;
  }
  return error;
}

/**
 * Valida y normaliza el body de una operacion.
 *
 * Pura y sin base, para testearla sola (igual que `validarDatosMovimiento`).
 * Devuelve un objeto nuevo con solo los campos conocidos: un `comercioId` o un
 * `usuarioId` en el body se pierden aca, y tambien un `tipo`, `proveedorId` o
 * `motivo` que venga adentro de un renglon (el tipo y el proveedor son de la
 * operacion entera).
 *
 * Cada renglon pasa por `validarDatosMovimiento`, asi que una cantidad, un
 * producto o una ubicacion se aceptan o se rechazan exactamente igual que en
 * un movimiento suelto, con el mismo mensaje. La cantidad sale ya con signo.
 *
 * Los ids se pasan a minuscula: `esUuid` acepta mayusculas y Postgres no las
 * distingue, pero para JavaScript 'AAAA...' y 'aaaa...' son distintos. Sin
 * esto, el mismo producto escrito de las dos formas se ordenaria y se
 * agruparia como si fueran dos (mismo criterio que la transferencia).
 */
export function validarDatosOperacion(datosCrudos = {}) {
  const datos = datosCrudos ?? {};

  const tipo =
    typeof datos.tipo === "string" ? datos.tipo.trim().toLowerCase() : "";

  if (!TIPOS_DE_OPERACION.includes(tipo)) {
    throw new ErrorDeNegocio(
      `El tipo de operación no es válido. Los aceptados son: ${TIPOS_DE_OPERACION.join(", ")}`,
      400,
    );
  }

  let proveedorId = null;

  if (datos.proveedorId !== undefined && datos.proveedorId !== null) {
    // 400 y no ignorarlo: un proveedor en una venta es un error del cliente,
    // y descartarlo en silencio le haria creer que quedo registrado.
    if (tipo !== "compra") {
      throw new ErrorDeNegocio("El proveedor solo se indica en una compra", 400);
    }
    if (!esUuid(datos.proveedorId)) {
      throw new ErrorDeNegocio("El proveedor indicado no es válido", 400);
    }
    proveedorId = datos.proveedorId.toLowerCase();
  }

  const { renglones } = datos;

  if (!Array.isArray(renglones) || renglones.length === 0) {
    throw new ErrorDeNegocio(
      "La operación tiene que traer al menos un producto",
      400,
    );
  }

  if (renglones.length > RENGLONES_MAXIMOS) {
    throw new ErrorDeNegocio(
      `La operación no puede tener más de ${RENGLONES_MAXIMOS} renglones`,
      400,
    );
  }

  return {
    tipo,
    proveedorId,
    renglones: renglones.map((crudo, indice) => {
      // Antes de `validarDatosMovimiento`: con `null` leeria
      // `null.productoId` y saldria un 500.
      if (crudo === null || typeof crudo !== "object" || Array.isArray(crudo)) {
        throw enRenglon(
          new ErrorDeNegocio(
            "Cada renglón tiene que ser un objeto con productoId y cantidad",
            400,
          ),
          indice,
        );
      }

      let validado;
      try {
        validado = validarDatosMovimiento({
          productoId: crudo.productoId,
          tipo,
          cantidad: crudo.cantidad,
          ubicacionId: crudo.ubicacionId,
        });
      } catch (error) {
        throw enRenglon(error, indice);
      }

      return {
        indice,
        productoId: validado.productoId.toLowerCase(),
        ubicacionId: validado.ubicacionId?.toLowerCase(),
        cantidad: validado.cantidad,
      };
    }),
  };
}

/**
 * Compara dos ids en el orden en que Postgres ordena los uuid.
 *
 * `<` y no `localeCompare`: el uuid de Postgres se compara byte a byte, y para
 * uuids en minuscula eso es lo mismo que comparar los textos caracter por
 * caracter. `localeCompare` sigue reglas del idioma y no garantiza ese orden.
 */
function compararIds(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * El orden en que se aplican los renglones: por producto y despues por
 * ubicacion.
 *
 * ES LO QUE EVITA EL DEADLOCK ENTRE OPERACIONES SIMULTANEAS.
 *
 * `aplicarMovimiento` bloquea la fila de stock de cada renglon justo antes de
 * tocarla. Si dos operaciones recorrieran sus renglones en el orden en que
 * llegaron —una [A, B] y otra [B, A]—, cada una tomaria una fila y esperaria
 * la de la otra, y Postgres abortaria una con 40P01 (un 500). Recorriendo
 * siempre en el mismo orden global, la segunda espera en la primera fila que
 * comparten y no puede quedar tomando otra que la primera necesite.
 *
 * Bloquear todo de entrada con un solo SELECT ... FOR UPDATE no alcanza: una
 * compra a una ubicacion donde el producto nunca tuvo stock no tiene fila que
 * bloquear, y la crea el upsert. Dos compras que crean filas nuevas en orden
 * inverso tambien se esperan entre si. Aplicando en orden, tambien esas
 * esperas siguen el orden global.
 *
 * Es el mismo orden que la transferencia de HU-12 (mismo producto, ubicaciones
 * por id ascendente), asi que una transferencia y una operacion tampoco se
 * cruzan. `sort` es estable: un producto repetido en la misma ubicacion
 * conserva el orden de la lista, y el stock se valida contra la suma.
 */
function ordenDeAplicacion(a, b) {
  return (
    compararIds(a.productoId, b.productoId) ||
    compararIds(a.ubicacionId, b.ubicacionId)
  );
}

/**
 * Registra una venta o una compra de varios productos (HU-34).
 *
 * Todo o nada: todos los renglones en una sola transaccion. Si uno falla, el
 * error dice cual (`renglon`) y no queda ningun movimiento, ni un saldo
 * tocado, ni una alerta.
 *
 * Los errores de datos (producto, ubicacion) se informan por el primer renglon
 * de la lista que los tiene. El stock insuficiente, por el primero que falla
 * en el orden en que se aplican (ver `ordenDeAplicacion`).
 *
 * @returns {Promise<{ renglones: Array<{ movimiento: object, stock: object }> }>}
 *   En el mismo orden en que llegaron. Con un producto repetido, cada `stock`
 *   es el saldo que quedo despues de ese renglon.
 */
export async function registrarOperacion(comercioId, usuarioId, datosCrudos = {}) {
  const datos = validarDatosOperacion(datosCrudos);

  const { resultados, evaluadas } = await db.transaction(async (tx) => {
    // La FK sola no alcanza: valida que el proveedor exista, no de quien es.
    // Error de la operacion entera, sin renglon.
    const proveedorId = datos.proveedorId
      ? await exigirProveedorDelComercio(tx, comercioId, datos.proveedorId)
      : null;

    // Una verificacion por producto distinto y no una por renglon: un producto
    // repetido no necesita mirarse dos veces. En el orden de la lista, asi el
    // error apunta al primer renglon que lo trae.
    const productosVerificados = new Set();
    for (const renglon of datos.renglones) {
      if (productosVerificados.has(renglon.productoId)) continue;
      try {
        await exigirProductoDelComercio(tx, comercioId, renglon.productoId);
      } catch (error) {
        throw enRenglon(error, renglon.indice);
      }
      productosVerificados.add(renglon.productoId);
    }

    // Lo mismo con las ubicaciones. La clave "" es "no la mando": se resuelve
    // una vez, a la unica del comercio o al 400 de que hay varias.
    const ubicaciones = new Map();
    for (const renglon of datos.renglones) {
      const clave = renglon.ubicacionId ?? "";
      if (ubicaciones.has(clave)) continue;
      try {
        ubicaciones.set(
          clave,
          await resolverUbicacion(tx, comercioId, renglon.ubicacionId),
        );
      } catch (error) {
        throw enRenglon(error, renglon.indice);
      }
    }

    // Ordenados por la ubicacion ya resuelta: "la unica" omitida y la misma
    // mandada explicita tienen que caer en el mismo lugar del orden.
    const aAplicar = datos.renglones
      .map((renglon) => ({
        ...renglon,
        ubicacionId: ubicaciones.get(renglon.ubicacionId ?? ""),
      }))
      .sort(ordenDeAplicacion);

    const porRenglon = new Array(datos.renglones.length);
    // Insertados en el orden de aplicacion, que va por producto: al recorrerlo
    // despues, los productos salen ordenados por id.
    const ultimoMovimientoPorProducto = new Map();

    for (const renglon of aAplicar) {
      let aplicado;
      try {
        // `evaluarAlerta: false`: con varios renglones del mismo producto, la
        // alerta se evalua una sola vez, al final (ver abajo).
        aplicado = await aplicarMovimiento(tx, {
          comercioId,
          productoId: renglon.productoId,
          ubicacionId: renglon.ubicacionId,
          usuarioId,
          tipo: datos.tipo,
          cantidad: renglon.cantidad,
          proveedorId,
          evaluarAlerta: false,
        });
      } catch (error) {
        throw enRenglon(error, renglon.indice);
      }

      porRenglon[renglon.indice] = {
        movimiento: aplicado.movimiento,
        stock: aplicado.stock,
      };
      ultimoMovimientoPorProducto.set(renglon.productoId, aplicado.movimiento);
    }

    // La alerta (HU-17), una vez por producto y con el stock ya final, como
    // ultimo paso de la transaccion: si falla, se lleva la operacion entera,
    // igual que en un movimiento suelto. Evaluar despues de cada renglon
    // abriria y cerraria alertas que nunca existieron, como la pata de salida
    // de una transferencia.
    //
    // En orden de producto, y despues de haber tomado todas las filas de
    // stock: `evaluarAlertaDeStock` bloquea la fila de `producto`, y tomando
    // siempre stock antes que producto, y los productos en el mismo orden,
    // dos operaciones no se pueden esperar en circulo.
    const alertas = [];
    for (const [productoId, movimiento] of ultimoMovimientoPorProducto) {
      const alerta = await evaluarAlertaDeStock(tx, {
        comercioId,
        productoId,
        movimientoId: movimiento.id,
      });
      alertas.push({ alerta, movimiento });
    }

    return { resultados: porRenglon, evaluadas: alertas };
  });

  // Push de reposicion (HU-18), despues del commit y sin esperarlo, igual que
  // `registrarMovimiento`: si la operacion fallo nunca se llega aca, y si el
  // servicio de push falla la operacion ya quedo guardada. Uno por producto,
  // con su alerta y su ultimo movimiento: la regla "una entrada no avisa" la
  // sigue decidiendo push.service.js mirando ese movimiento.
  for (const { alerta, movimiento } of evaluadas) {
    programarAvisoDeReposicion(comercioId, alerta, movimiento);
  }

  return { renglones: resultados };
}
