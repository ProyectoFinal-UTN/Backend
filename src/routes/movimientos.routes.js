import { Router } from "express";
import * as controller from "../controllers/movimientos.controller.js";
import {
  requireAuth,
  requirePermission,
} from "../middlewares/auth.middleware.js";

const router = Router();

// Todo lo de acá exige sesión. `requireAuth` deja el `comercioId` y el usuario
// en `req`, que es lo que hace que cada comercio mueva solo su propio stock.
router.use(requireAuth);

/**
 * @openapi
 * /api/movimientos:
 *   get:
 *     summary: Historial de movimientos de stock con filtros (HU-14)
 *     description: >
 *       Devuelve el libro de movimientos del comercio, del más nuevo al más
 *       viejo y paginado. Los filtros son opcionales y combinables entre sí.
 *
 *
 *       Cada movimiento trae todos sus datos asociados: producto (aunque esté
 *       dado de baja), ubicación y usuario que lo registró. La `cantidad` sale
 *       con signo, tal como está en el libro: entrada `+`, salida `−`.
 *
 *
 *       `desde` y `hasta` son instantes con zona, no días: el cliente resuelve
 *       dónde empieza y termina el día en la hora local del usuario y manda los
 *       límites ya calculados. Los dos son inclusivos.
 *
 *
 *       Lo pueden consultar los tres roles (`movimiento: read`).
 *     tags: [Movimientos]
 *     parameters:
 *       - in: query
 *         name: desde
 *         schema: { type: string, format: date-time, example: "2026-09-01T03:00:00.000Z" }
 *         description: Fecha y hora mínima, inclusiva. ISO 8601 con zona.
 *       - in: query
 *         name: hasta
 *         schema: { type: string, format: date-time, example: "2026-09-19T02:59:59.999Z" }
 *         description: Fecha y hora máxima, inclusiva. ISO 8601 con zona.
 *       - in: query
 *         name: productoId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: tipo
 *         schema:
 *           type: string
 *           enum: [compra, venta, ajuste, merma, transferencia]
 *       - in: query
 *         name: proveedorId
 *         schema: { type: string, format: uuid }
 *         description: >
 *           Proveedor asociado al movimiento (HU-19). Incluye los dados de
 *           baja: el historial sigue mostrando a quién se le compró.
 *       - in: query
 *         name: ubicacionId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: pagina
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limite
 *         schema: { type: integer, minimum: 1, default: 50, maximum: 200 }
 *         description: Si se pide más del máximo, se recorta a 200.
 *     responses:
 *       200:
 *         description: Página de movimientos y datos de paginación
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 movimientos:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string, format: uuid }
 *                       fecha: { type: string, format: date-time }
 *                       tipo: { type: string, example: venta }
 *                       cantidad: { type: integer, example: -3 }
 *                       motivo: { type: string, nullable: true }
 *                       proveedorId: { type: string, format: uuid, nullable: true }
 *                       transferenciaId: { type: string, format: uuid, nullable: true }
 *                       producto:
 *                         type: object
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           nombre: { type: string }
 *                           codigoBarras: { type: string }
 *                           unidadMedida: { type: string }
 *                           activo: { type: boolean }
 *                       ubicacion:
 *                         type: object
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           nombre: { type: string }
 *                       usuario:
 *                         type: object
 *                         description: >
 *                           Quién registró el movimiento. El `correo` solo
 *                           viene para los roles que pueden ver el equipo
 *                           (`member: ["read"]`, hoy propietario y gerente):
 *                           un empleado ve el nombre de sus compañeros, no sus
 *                           correos (HU-32).
 *                         properties:
 *                           id: { type: string }
 *                           nombre: { type: string }
 *                           correo:
 *                             type: string
 *                             description: >
 *                               Solo con `member: ["read"]`.
 *                 paginacion:
 *                   type: object
 *                   properties:
 *                     pagina: { type: integer }
 *                     limite: { type: integer }
 *                     total: { type: integer }
 *                     totalPaginas: { type: integer }
 *       400:
 *         description: >
 *           Algún filtro es inválido: fecha sin formato ISO con zona, `desde`
 *           posterior a `hasta`, tipo desconocido, id que no es UUID, o
 *           `pagina`/`limite` que no son enteros positivos
 *       401:
 *         description: No hay sesión activa
 *       403:
 *         description: El rol no puede consultar movimientos
 */
router.get(
  "/",
  requirePermission({ movimiento: ["read"] }),
  controller.listar,
);

/**
 * @openapi
 * /api/movimientos:
 *   post:
 *     summary: Registra un movimiento de entrada o salida de stock (HU-13, HU-15)
 *     description: >
 *       Inserta el movimiento en el libro y actualiza el stock del producto en
 *       la misma transacción, de forma atómica. La `cantidad` se envía siempre
 *       como magnitud positiva: el signo lo determina el tipo (compra suma;
 *       venta y merma restan) y, en un ajuste, el campo `sentido`.
 *
 *
 *       Si el comercio tiene una sola ubicación, `ubicacionId` puede omitirse.
 *       No se permite descontar más unidades de las disponibles.
 *
 *
 *       Los ajustes y las mermas (HU-15) exigen `motivo`: son correcciones
 *       entre el stock del sistema y el real, y sin la explicación el libro
 *       registra la diferencia pero no por qué se produjo. Quedan
 *       diferenciados de compras y ventas por el campo `tipo`.
 *     tags: [Movimientos]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [productoId, tipo, cantidad]
 *             properties:
 *               productoId: { type: string, format: uuid }
 *               tipo:
 *                 type: string
 *                 enum: [compra, venta, ajuste, merma]
 *                 description: >
 *                   `transferencia` no se acepta acá: esos movimientos los crea
 *                   el flujo de transferencia entre ubicaciones (HU-12), en
 *                   pares ligados.
 *               cantidad:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 2147483647
 *                 example: 3
 *                 description: >
 *                   Magnitud positiva, siempre. Tiene que ser un número JSON,
 *                   no una cadena.
 *               sentido:
 *                 type: string
 *                 enum: [entrada, salida]
 *                 description: Obligatorio solo cuando el tipo es `ajuste`.
 *               motivo:
 *                 type: string
 *                 maxLength: 255
 *                 example: Rotura de mercadería en el depósito
 *                 description: >
 *                   Por qué se hace el movimiento. **Obligatorio** cuando el
 *                   tipo es `ajuste` o `merma`, y no puede venir vacío ni en
 *                   blanco. En una compra o una venta es opcional: si no se
 *                   manda, se guarda `null`.
 *               ubicacionId:
 *                 type: string
 *                 format: uuid
 *                 description: >
 *                   Opcional si el comercio tiene una única ubicación.
 *               proveedorId:
 *                 type: string
 *                 format: uuid
 *                 description: >
 *                   Proveedor asociado, cuando corresponde (típicamente en una
 *                   compra). Tiene que ser un proveedor activo del comercio
 *                   (HU-19).
 *     responses:
 *       201:
 *         description: >
 *           Movimiento registrado. Devuelve el movimiento (con la cantidad ya
 *           con signo) y el stock resultante de esa ubicación.
 *       400:
 *         description: >
 *           Datos inválidos, ajuste sin sentido, ajuste o merma sin `motivo`,
 *           `motivo` de más de 255 caracteres, o falta `ubicacionId` en un
 *           comercio con más de una ubicación
 *       401:
 *         description: No hay sesión activa
 *       403:
 *         description: El rol no puede registrar movimientos
 *       404:
 *         description: El producto, la ubicación o el proveedor no existen en este comercio
 *       409:
 *         description: >
 *           El movimiento no entra contra el stock actual: o no hay unidades
 *           suficientes para descontar, o el saldo resultante superaría el
 *           máximo de 2147483647.
 */
router.post(
  "/",
  requirePermission({ movimiento: ["create"] }),
  controller.registrar,
);

/**
 * @openapi
 * /api/movimientos/operaciones:
 *   post:
 *     summary: Registra una venta o una compra de varios productos en una sola operación (HU-34)
 *     description: >
 *       Cada renglón genera su propio movimiento y actualiza el stock de su
 *       producto y ubicación, todo en una única transacción: **se registra
 *       todo o nada**. Si un renglón falla, no queda ninguno registrado y la
 *       respuesta indica cuál falló en el campo `renglon`.
 *
 *
 *       Las reglas de cada renglón son las de un movimiento suelto
 *       (`POST /api/movimientos`): la `cantidad` va siempre como magnitud
 *       positiva y el signo lo pone el tipo (la venta resta, la compra suma),
 *       no se puede descontar más de lo disponible, y `ubicacionId` puede
 *       omitirse si el comercio tiene una sola ubicación.
 *
 *
 *       El mismo producto puede venir en más de un renglón: se aplican uno
 *       tras otro y el stock se valida contra la suma.
 *
 *
 *       Las alertas de reposición (HU-17) se evalúan una vez por producto con
 *       el stock final, y el aviso push (HU-18) sale igual que con un
 *       movimiento suelto: solo en ventas y solo si la operación se registró.
 *
 *
 *       Lo pueden usar los tres roles (`movimiento: create`).
 *     tags: [Movimientos]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [tipo, renglones]
 *             properties:
 *               tipo:
 *                 type: string
 *                 enum: [venta, compra]
 *                 description: >
 *                   Para toda la operación. Ajustes, mermas y transferencias
 *                   no se aceptan acá.
 *               proveedorId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *                 description: >
 *                   Opcional, una sola vez para toda la operación y **solo en
 *                   una compra**: en una venta da 400. Tiene que ser un
 *                   proveedor activo del comercio (HU-19).
 *               renglones:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 100
 *                 items:
 *                   type: object
 *                   required: [productoId, cantidad]
 *                   properties:
 *                     productoId: { type: string, format: uuid }
 *                     cantidad:
 *                       type: integer
 *                       minimum: 1
 *                       maximum: 2147483647
 *                       description: Magnitud positiva, como número JSON.
 *                     ubicacionId:
 *                       type: string
 *                       format: uuid
 *                       description: Opcional si el comercio tiene una única ubicación.
 *           example:
 *             tipo: compra
 *             proveedorId: 3f0c6a52-1f7e-4d4b-9a0e-6f7d2b1c9e10
 *             renglones:
 *               - productoId: 9b2d4e1a-5c3f-4a7b-8e6d-1f2a3b4c5d6e
 *                 cantidad: 12
 *                 ubicacionId: 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d
 *               - productoId: 7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f
 *                 cantidad: 6
 *                 ubicacionId: 0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d
 *     responses:
 *       201:
 *         description: >
 *           Operación registrada. Un elemento por renglón, **en el mismo orden
 *           en que llegaron**, con el movimiento creado (cantidad ya con signo)
 *           y el saldo que quedó en esa ubicación después de ese renglón.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 renglones:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       movimiento:
 *                         type: object
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           productoId: { type: string, format: uuid }
 *                           ubicacionId: { type: string, format: uuid }
 *                           usuarioId: { type: string }
 *                           tipo: { type: string, example: venta }
 *                           cantidad: { type: integer, example: -2 }
 *                           proveedorId: { type: string, format: uuid, nullable: true }
 *                           fecha: { type: string, format: date-time }
 *                       stock:
 *                         type: object
 *                         properties:
 *                           id: { type: string, format: uuid }
 *                           ubicacionId: { type: string, format: uuid }
 *                           cantidad: { type: integer, example: 18 }
 *       400:
 *         description: >
 *           Datos inválidos. **Sin `renglon`** cuando el problema es de la
 *           operación: tipo que no es venta ni compra, `renglones` ausente,
 *           vacío o con más de 100, proveedor en una venta o con formato
 *           inválido. **Con `renglon`** cuando es de un renglón: no es un
 *           objeto, `productoId` mal formado, cantidad que no es un entero
 *           entre 1 y 2147483647, o falta `ubicacionId` en un comercio con
 *           más de una ubicación.
 *         content:
 *           application/json:
 *             schema: { $ref: "#/components/schemas/ErrorDeOperacion" }
 *             example: { error: "La cantidad debe ser un número entero entre 1 y 2147483647", renglon: 2 }
 *       401:
 *         description: No hay sesión activa
 *       403:
 *         description: El rol no puede registrar movimientos
 *       404:
 *         description: >
 *           Algo no existe en este comercio. **Con `renglon`**: el producto
 *           (inexistente, dado de baja o de otro comercio) o la ubicación.
 *           **Sin `renglon`**: el proveedor (inexistente, dado de baja o de
 *           otro comercio).
 *         content:
 *           application/json:
 *             schema: { $ref: "#/components/schemas/ErrorDeOperacion" }
 *             example: { error: "El producto no existe", renglon: 0 }
 *       409:
 *         description: >
 *           Un renglón no entra contra el stock: no hay unidades suficientes
 *           (contando los renglones anteriores del mismo producto y ubicación,
 *           así que el disponible del mensaje puede ser menor al stock real)
 *           o el saldo superaría el máximo. Siempre con `renglon`. No se
 *           registra ningún renglón. Los renglones se aplican ordenados por
 *           producto y ubicación: si hay más de uno sin stock, se informa el
 *           primero en ese orden, que puede no ser el primero de la lista.
 *         content:
 *           application/json:
 *             schema: { $ref: "#/components/schemas/ErrorDeOperacion" }
 *             example: { error: "Stock insuficiente: hay 3 unidades disponibles y se intentan descontar 5", renglon: 1 }
 * components:
 *   schemas:
 *     ErrorDeOperacion:
 *       type: object
 *       required: [error]
 *       properties:
 *         error:
 *           type: string
 *           description: Mensaje para mostrar al usuario.
 *         renglon:
 *           type: integer
 *           minimum: 0
 *           description: >
 *             Posición del renglón que falló en la lista enviada, empezando
 *             en 0. Solo viene cuando el error es de un renglón.
 */
router.post(
  "/operaciones",
  requirePermission({ movimiento: ["create"] }),
  controller.registrarOperacion,
);

export default router;
