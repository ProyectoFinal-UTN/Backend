import { verInvitacion } from "./miembros.service.js";

/**
 * Alta de comercios con habilitación previa (T-27).
 *
 * En producción no cualquiera puede crearse un comercio: primero se habla con
 * el comercio y recién después se le da acceso. El motivo es que todos los
 * comercios comparten recursos chicos y finitos —la base de Neon (1 GB en el
 * plan gratis: si se llena, nadie más puede guardar), el crédito del asistente
 * y el cupo de correos— y con el registro abierto alcanza un bot o un curioso
 * para gastarlos.
 *
 * Hay dos maneras de entrar con el registro cerrado:
 *
 * - **El correo está habilitado** (`CORREOS_HABILITADOS`): se registra y queda
 *   como propietario de su comercio, igual que antes (HU-1).
 * - **Trae una invitación vigente** (HU-4): se suma a un comercio que ya
 *   existe. No hace falta habilitar su correo, porque no crea un comercio
 *   nuevo: el propietario que lo invitó ya está habilitado. Tampoco se exige que
 *   el correo coincida con el de la invitación, por lo mismo.
 *
 * La regla de fondo es una sola, `puedeTenerComercioPropio`, y la consultan
 * los tres lugares que crean un comercio: el registro, el plan B de una
 * invitación que falló (`auth.js`) y la reparación de un alta a medias
 * (`sesion.service.js`). Si alguno no la consultara, sería la puerta trasera de
 * los otros dos.
 *
 * Las variables se leen en cada llamada y no al cargar el módulo: así un
 * cambio en Render se aplica sin tocar código y los tests pueden probar los
 * dos modos en la misma corrida.
 */

/**
 * Si cualquiera puede crearse un comercio.
 *
 * Fuera de producción queda abierto por defecto, para que el desarrollo local,
 * la CI y los E2E —que registran comercios por API— sigan andando sin
 * configurar nada. En producción queda cerrado por defecto: si alguien se
 * olvida la variable, el error es que un comercio no puede entrar, que se ve y
 * se arregla, y no que el registro quede abierto sin que nadie lo note.
 *
 * `REGISTRO_ABIERTO=true` o `false` gana sobre el default en cualquier entorno.
 */
export function registroAbierto() {
  const valor = process.env.REGISTRO_ABIERTO?.trim().toLowerCase();

  if (valor === "true") {
    return true;
  }

  if (valor === "false") {
    return false;
  }

  return process.env.NODE_ENV !== "production";
}

function normalizarCorreo(correo) {
  return typeof correo === "string" ? correo.trim().toLowerCase() : "";
}

/**
 * Los correos habilitados, separados por coma en `CORREOS_HABILITADOS`.
 *
 * Se comparan sin mayúsculas ni espacios: Better Auth guarda el correo en
 * minúsculas, y quien carga la lista en Render no tiene por qué saberlo.
 */
export function correosHabilitados() {
  return new Set(
    (process.env.CORREOS_HABILITADOS ?? "")
      .split(",")
      .map(normalizarCorreo)
      .filter(Boolean),
  );
}

/** Si esta persona puede ser propietaria de un comercio nuevo. */
export function puedeTenerComercioPropio(correo) {
  if (registroAbierto()) {
    return true;
  }

  const normalizado = normalizarCorreo(correo);

  return normalizado !== "" && correosHabilitados().has(normalizado);
}

/**
 * Si el id corresponde a una invitación que todavía se puede usar.
 *
 * Cualquier error cuenta como "no": una invitación vencida, una usada, un id
 * con formato inválido o un problema con la base. Con el registro cerrado eso
 * termina en rechazar el alta, que es el lado seguro.
 */
async function tieneInvitacionVigente(invitacionId) {
  if (typeof invitacionId !== "string" || invitacionId.trim() === "") {
    return false;
  }

  try {
    await verInvitacion(invitacionId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Si se puede crear la cuenta. Lo consulta el registro antes de escribir nada
 * en la base, así un alta rechazada no deja ni el usuario ni el comercio.
 *
 * @param {{ correo: string, invitacionId?: string }} datos
 * @returns {Promise<boolean>}
 */
export async function altaPermitida({ correo, invitacionId }) {
  if (puedeTenerComercioPropio(correo)) {
    return true;
  }

  return tieneInvitacionVigente(invitacionId);
}
