import * as kpisService from "../services/kpis.service.js";
import * as detalleService from "../services/kpisDetalle.service.js";

/**
 * Controller del dashboard de KPIs (HU-22) y del detalle de un KPI (HU-24).
 *
 * Solo traduce HTTP: lee `req`, llama al service y arma la respuesta. Sin
 * logica de negocio y sin tocar la base. El `comercioId` sale de `req`, donde
 * lo deja `requireAuth` a partir de la sesion.
 */

export async function obtener(req, res, next) {
  try {
    res.json(await kpisService.obtenerKpis(req.comercioId, req.query));
  } catch (error) {
    next(error);
  }
}

/** El desglose de un indicador (HU-24). El indicador llega en la ruta. */
export async function obtenerDetalle(req, res, next) {
  try {
    res.json(
      await detalleService.detalleDeIndicador(
        req.comercioId,
        req.params.indicador,
        req.query,
      ),
    );
  } catch (error) {
    next(error);
  }
}
