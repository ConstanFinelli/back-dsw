import rateLimit from 'express-rate-limit';
import type { AuthenticatedRequest } from './auth.middleware.js';

const friendlyMessage = (mins: number) => ({
  error: `Has excedido el número de intentos permitidos. Por seguridad, deberás esperar ${mins} minutos antes de volver a intentarlo.`
});

export const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: friendlyMessage(15),
  skip: () => process.env.NODE_ENV === 'test'
});

export const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Demasiados registros. Reintentá más tarde.' },
  skip: () => process.env.NODE_ENV === 'test'
});

export const paymentCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  keyGenerator: (req) => {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.id || 'anonymous';
    const reservationId = req.params.reservationId || 'unknown';
    return `${userId}_${reservationId}`;
  },
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Demasiadas consultas de pago. Esperá unos segundos.' },
  skip: () => process.env.NODE_ENV === 'test'
});
