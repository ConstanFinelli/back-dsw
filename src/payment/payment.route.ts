import { Router } from 'express';
import { authenticateWithCategories } from '../middlewares/auth.middleware.js';
import { paymentCheckLimiter } from '../middlewares/rateLimit.middleware.js';
import { Roles } from '../constants/roles.js';
import {
  checkPaymentStatus,
  createBalancePreference,
  createDepositPreference,
  getPaymentStatus,
} from './payment.controller.js';

export const paymentRouter = Router();

/**
 * Pagos con MercadoPago (Checkout Pro + polling).
 *
 * Solo el cliente dueño de la reserva o un ADMIN. La validación de ownership
 * se hace en el controller porque `verifyReservationOwnership` también admite
 * al dueño de la cancha, y acá el negocio no debe ver ni operar pagos.
 */
paymentRouter.post(
  '/deposit/:reservationId',
  authenticateWithCategories([Roles.USER, Roles.ADMIN]),
  createDepositPreference
);

paymentRouter.post(
  '/balance/:reservationId',
  authenticateWithCategories([Roles.USER, Roles.ADMIN]),
  createBalancePreference
);

paymentRouter.get(
  '/check/:reservationId',
  authenticateWithCategories([Roles.USER, Roles.ADMIN]),
  paymentCheckLimiter,
  checkPaymentStatus
);

paymentRouter.get(
  '/status/:reservationId',
  authenticateWithCategories([Roles.USER, Roles.ADMIN]),
  getPaymentStatus
);
