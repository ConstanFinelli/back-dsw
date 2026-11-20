import { Request, Response, NextFunction } from 'express';
import orm from '../shared/db/orm.js';
import { Pitch } from '../pitch/pitch.entities.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { repository as pitchRepository } from '../pitch/pitch.repository.js';
import { repository as reservationRepository } from '../reservation/reservation.repository.js';
import { BusinessRepository } from '../business/business.repository.js';
import { AuthenticatedRequest } from './auth.middleware.js';
import { Roles } from '../constants/roles.js';

export function requireRoles(allowedRoles: string[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({ message: 'Unauthenticated' });
      return;
    }

    // Admin siempre puede
    if (req.user.category === Roles.ADMIN) return next();

    if (!allowedRoles.includes(req.user.category)) {
      res.status(403).json({ message: 'Access denied. Insufficient role' });
      return;
    }

    next();
  };
}

export async function verifyPitchOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthenticated' });
    return;
  }

  const id = Number(req.params.id || req.body.id);
  if (!id) {
    res.status(400).json({ message: 'Pitch id is required' });
    return;
  }

  try {
    // comprobar existencia y propiedad usando el repositorio (más reutilizable)
    const exists = await pitchRepository.findOne(id).catch(() => null);
    if (!exists) {
      res.status(404).json({ message: 'Pitch not found' });
      return;
    }

    if (req.user.category === Roles.ADMIN) {
      next();
      return;
    }

    const owned = await pitchRepository.isOwnedBy(id, req.user.id);
    if (owned) {
      next();
      return;
    }

    res.status(403).json({ message: 'Forbidden. Not pitch owner' });
    return;
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
    return;
  }
}

export async function verifyReservationOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthenticated' });
    return;
  }

  const id = Number(req.params.id || req.body.id);
  if (!id) {
    res.status(400).json({ message: 'Reservation id is required' });
    return;
  }

  try {
    // verificar existencia
    const exists = await reservationRepository.findOne(id).catch(() => null);
    if (!exists) {
      res.status(404).json({ message: 'Reservation not found' });
      return;
    }

    if (req.user.category === Roles.ADMIN) {
      next();
      return;
    }

    const ownedByUser = await reservationRepository.isOwnedByUser(id, req.user.id);
    if (ownedByUser) {
      next();
      return;
    }

    const ownedByBusinessOwner = await reservationRepository.isOwnedByBusinessOwner(id, req.user.id);
    if (ownedByBusinessOwner) {
      next();
      return;
    }

    res.status(403).json({ message: 'Forbidden. Not reservation owner or pitch owner' });
    return;
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
    return;
  }
}

/**
 * Valida que el usuario autenticado cree reservas solo a su nombre (o que sea admin).
 * Se usa en POST /add, donde el userId viene en req.body.user.
 */
export function validateReservationOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthenticated' });
    return;
  }

  const userId = Number(req.body?.user);
  if (!userId || Number.isNaN(userId)) {
    res.status(400).json({ message: 'User id is required' });
    return;
  }

  if (req.user.category === Roles.ADMIN) {
    next();
    return;
  }

  if (Number(req.user.id) !== userId) {
    res.status(403).json({ message: 'Forbidden. Cannot create a reservation for another user' });
    return;
  }

  next();
}

/**
 * Lógica compartida de validación de ownership de negocio.
 * Lee el id desde req.params[paramName] o req.body[paramName].
 *
 * `adminBypassBeforeLookup` preserva el orden histórico de cada middleware:
 * - verifyBusinessOwnership valida id y existencia ANTES del bypass de admin.
 * - verifyBusinessIdOwnership aplica el bypass de admin ANTES de validar.
 */
async function checkBusinessOwnership(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
  paramName: string,
  adminBypassBeforeLookup: boolean
): Promise<void> {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthenticated' });
    return;
  }

  if (adminBypassBeforeLookup && req.user.category === Roles.ADMIN) {
    next();
    return;
  }

  const businessId = Number(req.params[paramName] || req.body[paramName]);
  if (!businessId || Number.isNaN(businessId)) {
    res.status(400).json({ message: 'Business id is required' });
    return;
  }

  try {
    const repository = new BusinessRepository();
    const business = await repository.findOne(businessId).catch(() => null);
    if (!business) {
      res.status(404).json({ message: 'Business not found' });
      return;
    }

    if (req.user.category === Roles.ADMIN) {
      next();
      return;
    }

    const ownerId = Number(business.owner?.id);
    if (ownerId && ownerId === Number(req.user.id)) {
      next();
      return;
    }

    res.status(403).json({ message: 'Forbidden. Not business owner' });
    return;
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error' });
    return;
  }
}

export async function verifyBusinessOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  return checkBusinessOwnership(req, res, next, 'id', false);
}

/**
 * Valida que el usuario autenticado consulte solo sus propios recursos (o que sea admin).
 * Se usa en GET /findAllFromUser/:id, donde el :id es el id del usuario dueño de los datos.
 */
export function verifyUserOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthenticated' });
    return;
  }

  const id = Number(req.params.id);
  if (!id || Number.isNaN(id)) {
    res.status(400).json({ message: 'User id is required' });
    return;
  }

  if (req.user.category === Roles.ADMIN) {
    next();
    return;
  }

  if (id === Number(req.user.id)) {
    next();
    return;
  }

  res.status(403).json({ error: 'Unauthorized' });
  return;
}

/**
 * Valida que el usuario autenticado acceda solo a negocios propios (o que sea admin).
 * Igual que verifyBusinessOwnership pero lee req.params.businessId.
 */
export async function verifyBusinessIdOwnership(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  return checkBusinessOwnership(req, res, next, 'businessId', true);
}

export default {
  requireRoles,
  verifyPitchOwnership,
  verifyReservationOwnership,
  verifyBusinessOwnership,
  validateReservationOwnership,
  verifyUserOwnership,
  verifyBusinessIdOwnership,
};
