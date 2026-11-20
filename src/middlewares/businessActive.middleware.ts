import { NextFunction, Request, Response } from 'express';
import orm from '../shared/db/orm.js';
import { Pitch } from '../pitch/pitch.entities.js';

/**
 * Regla de dominio: un negocio deshabilitado no puede recibir reservas.
 * Devuelve el mensaje de error si la cancha pertenece a un negocio inactivo,
 * o `null` si el negocio está habilitado.
 */
export function pitchBusinessInactiveError(
  pitch: { business?: { active?: boolean } | null }
): string | null {
  if (!pitch.business || !pitch.business.active) {
    return 'El negocio no está habilitado para recibir reservas';
  }
  return null;
}

/**
 * Rechaza la operación cuando la cancha indicada pertenece a un negocio
 * deshabilitado (`Business.active === false`).
 *
 * Regla de dominio de estado del negocio, no de autorización: aplica a todos
 * los roles, incluido admin (no hay bypass). Debe ejecutarse después de la
 * validación del schema y antes de persistir la reserva (fail-fast).
 *
 * Lee el id de la cancha desde `req.body.pitch`.
 */
export async function validateBusinessActive(req: Request, res: Response, next: NextFunction): Promise<void> {
  const pitchId = Number(req.body?.pitch);

  if (!pitchId || Number.isNaN(pitchId)) {
    // La validación del schema de la ruta ya se encarga de rechazar un pitch ausente.
    next();
    return;
  }

  try {
    const em = orm.em.fork();
    const pitch = await em.findOne(Pitch, { id: pitchId }, { populate: ['business'] });

    if (!pitch) {
      res.status(400).json({ error: 'Could not find a pitch' });
      return;
    }

    const inactiveError = pitchBusinessInactiveError(pitch);
    if (inactiveError) {
      res.status(400).json({ error: inactiveError });
      return;
    }

    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
}
