import * as movimientosService from "../services/movimientos.service.js";
import * as operacionService from "../services/movimientosOperacion.service.js";

/**
 * Controllers del registro de movimientos de stock (HU-13).
 *
 * Solo traducen HTTP: leen `req`, llaman al service y arman la respuesta. Sin
 * logica de negocio y sin tocar la base. El `comercioId` y el `usuarioId` salen
 * de `req`, donde los deja `requireAuth` a partir de la sesion, nunca del body.
 */

export async function listar(req, res, next) {
  try {
    res.json(
      await movimientosService.listarMovimientos(
        req.comercioId,
        req.query,
        req.rol,
      ),
    );
  } catch (error) {
    next(error);
  }
}

export async function registrar(req, res, next) {
  try {
    const registrado = await movimientosService.registrarMovimiento(
      req.comercioId,
      req.usuario.id,
      req.body,
    );
    res.status(201).json(registrado);
  } catch (error) {
    next(error);
  }
}

/** Venta o compra de varios productos en una sola operacion (HU-34). */
export async function registrarOperacion(req, res, next) {
  try {
    const registrada = await operacionService.registrarOperacion(
      req.comercioId,
      req.usuario.id,
      req.body,
    );
    res.status(201).json(registrada);
  } catch (error) {
    next(error);
  }
}
