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

const allowedPaymentRoles = [Roles.USER, Roles.OWNER, Roles.ADMIN];

/**
 * Pagos con MercadoPago (Checkout Pro + polling).
 *
 * Solo el cliente dueño de la reserva o un ADMIN. Se admite `Roles.OWNER`
 * porque un dueño de negocio también puede reservar canchas como cliente; la
 * validación de ownership en el controller (`hasReservationAccess`) restringe
 * el acceso únicamente a `reservation.user` o `ADMIN`, impidiendo que el
 * dueño de la cancha opere pagos de reservas ajenas.
 */
paymentRouter.post(
  '/deposit/:reservationId',
  authenticateWithCategories(allowedPaymentRoles),
  createDepositPreference
);

paymentRouter.post(
  '/balance/:reservationId',
  authenticateWithCategories(allowedPaymentRoles),
  createBalancePreference
);

paymentRouter.get(
  '/check/:reservationId',
  authenticateWithCategories(allowedPaymentRoles),
  paymentCheckLimiter,
  checkPaymentStatus
);

paymentRouter.get(
  '/status/:reservationId',
  authenticateWithCategories(allowedPaymentRoles),
  getPaymentStatus
);
