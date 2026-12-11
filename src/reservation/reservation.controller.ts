import { Request, Response, NextFunction } from "express";
import { ReservationRepository } from "./reservation.repository.js";
import orm from "../shared/db/orm.js";
import { Reservation } from "./reservation.entities.js";
import { User } from "../user/user.entities.js";
import { Pitch } from "../pitch/pitch.entities.js";
import { PitchRepository } from "../pitch/pitch.repository.js";
import { BusinessRepository } from "../business/business.repository.js";
import { Schema } from "express-validator";
import { EntityManager, FilterQuery, LockMode } from "@mikro-orm/core";
import { Payment, PaymentStatus } from "../payment/payment.entities.js";
import { checkAndSendReminders } from "../jobs/reminderJob.js";
import { mailService } from "../services/mailService.js";
import { mercadoPagoService } from "../payment/mercadopago.service.js";
import { pitchBusinessInactiveError } from "../middlewares/businessActive.middleware.js";
import { AuthenticatedRequest } from "../middlewares/auth.middleware.js";
import { couponService } from '../coupon/coupon.service.js';
import { UserCoupon } from '../user_coupon/user_coupon.entities.js';
import { Roles } from "../constants/roles.js";
import {
  businessWallClockToInstant,
  parseDateOnlyInput,
  toDateOnlyString,
} from "../shared/utils/dateUtils.js";
import {
  serializeReservation,
  serializeReservationSlots,
} from "./reservation.serializer.js";
import {
  PAYMENT_HOLD_MINUTES,
  RELEASED_STATUSES,
  RESERVATION_STATUS,
  STATUS_VALUES,
  addMinutes,
  isFinalStatus,
  isValidTransition,
} from "./reservationStateMachine.js";

const repository = new ReservationRepository();

const em = orm.em.fork();

/** Estados de reserva que mantienen un cupón ocupado. */
const COUPON_HOLDING_STATUSES: readonly string[] = [
  RESERVATION_STATUS.PENDING_PAYMENT,
  RESERVATION_STATUS.CONFIRMED,
  RESERVATION_STATUS.READY_TO_PAY,
  RESERVATION_STATUS.IN_PROGRESS,
];

/**
 * Libera el cupón vinculado a una reserva solo si ninguna otra reserva activa lo está usando.
 * Firma por IDs (no por entidad) porque puede invocarse después de em.remove() + flush.
 */
export async function liberarSiVinculado(
  reservationId: number,
  userCouponId: number | null | undefined,
  em: EntityManager
): Promise<{ exito: boolean; motivo?: string }> {
  if (!userCouponId) {
    return { exito: false, motivo: 'La reserva no tiene cupón' };
  }

  // N1: ¿otra reserva activa tiene tomado el cupón AHORA?
  const otrasActivas = await em.count(Reservation, {
    userCoupon: userCouponId,
    status: { $in: COUPON_HOLDING_STATUSES },
    id: { $ne: reservationId },
  });

  if (otrasActivas > 0) {
    return { exito: false, motivo: 'El cupón está vinculado a otra reserva activa' };
  }

  return couponService.liberar(userCouponId, em);
}

/**
 * Estados cuyo cambio de estado lo define el polling de Mercado Pago.
 * `PUT /update/:id` no puede asignarlos: un usuario/owner no debe poder
 * simular pagos (pendiente_pago -> confirmada, listo_pagar -> en curso).
 */
const PAYMENT_MANAGED_STATUSES: readonly string[] = [
  RESERVATION_STATUS.PENDING_PAYMENT,
  RESERVATION_STATUS.CONFIRMED,
  RESERVATION_STATUS.READY_TO_PAY,
  RESERVATION_STATUS.IN_PROGRESS,
];

const PAYMENT_TRANSITION_ERROR =
  'Las transiciones entre estados de pago son automáticas. Use el endpoint correspondiente o contacte a ADMIN.';

/**
 * `listo_pagar` -> `ausente`: el dueño del negocio declara manualmente que el
 * cliente no se presentó (no pagó el resto dentro de la hora previa al turno).
 * Es una decisión de negocio: solo OWNER/ADMIN.
 */
const ABSENT_MARK_ERROR = 'Solo el dueño o administrador puede marcar como ausente';

/**
 * Estados desde los que el cliente/owner puede cancelar la reserva.
 *
 * Debe coincidir con las transiciones de cancelación de `VALID_TRANSITIONS`
 * (esto es, los estados que admiten `cancelada`) y excluir los estados
 * terminales (`completada`, `cancelada`, `ausente`, `expirada`,
 * `pago_rechazado`) y `en curso`.
 */
const CANCELLABLE_STATUSES: readonly string[] = [
  RESERVATION_STATUS.PENDING_PAYMENT,
  RESERVATION_STATUS.CONFIRMED,
  RESERVATION_STATUS.READY_TO_PAY,
];

/** Detecta violación del índice único parcial (reserva duplicada) en Postgres. */
function isUniqueSlotViolation(error: unknown): boolean {
  const err = error as { code?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = err?.code ?? err?.cause?.code;
  const message = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
  return code === '23505' || /idx_unique_reservation_slot|duplicate key/i.test(message);
}

function sendSlotConflict(res: Response): void {
  res.status(409).json({
    error: 'The selected time slot is already booked for this pitch.',
  });
}

/** Redondeo monetario a 2 decimales (evita errores de punto flotante). */
function round2(value: number | string): number {
  return Math.round(Number(value) * 100) / 100;
}

/** Normaliza una hora a 'HH:MM' (acepta 'HH:MM' y 'HH:MM:SS'). */
function toTimeOnlyString(value: string): string {
  return value.slice(0, 5);
}

export const ReservationSchema:Schema = {
  ReservationDate: {
    notEmpty: { errorMessage: 'Must specify a ReservationDate.' },
    isDate: { 
      errorMessage: 'ReservationDate must be a valid date.'
     }
  },
  ReservationTime: {
    notEmpty: { errorMessage: 'Must specify a ReservationTime.' },
    matches: {
      options: [/^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$/],
      errorMessage: 'ReservationTime must be in HH:MM:SS format.',
    },
    custom: {
      options: async(value, {req}) => {
        const pitchId = req.body.pitch;
        if (!pitchId) {
          throw new Error('Pitch ID is required to validate ReservationTime.');
        }
        const pitch = await em.findOne(Pitch, { id: pitchId }, {populate: ['business']});
        if (!pitch) {
            throw new Error('Could not find a pitch to validate ReservationTime.');
          }

        // Al actualizar (PUT /update/:id) la propia reserva no debe bloquearse a sí misma
        const reservationId = req.params?.id ? Number(req.params.id) : undefined;
        const overlapFilter: FilterQuery<Reservation> = {
          ReservationTime: value,
          ReservationDate: req.body.ReservationDate,
          pitch: pitchId,
          // Los estados que liberan el slot no bloquean la disponibilidad
          status: { $nin: RELEASED_STATUSES },
        };
        if (reservationId && !Number.isNaN(reservationId)) {
          overlapFilter.id = { $ne: reservationId };
        }

        const reservation = await em.findOne(Reservation, overlapFilter);
        if (reservation) {
          throw new Error('The selected time slot is already booked for this pitch.');
        }

        // Validar contra schedule del negocio
        const schedule = pitch.business.schedule as { day: number; open: string | null; close: string | null }[] | null;
        if (!schedule || schedule.length !== 7) {
          throw new Error('El negocio no tiene horarios configurados.');
        }

        // Obtener día de la semana de la reserva (1=lunes, 7=domingo).
        // La fecha es date-only: se parsea como medianoche UTC para que el día
        // calendario no dependa de la zona horaria del servidor.
        const reserveDate = parseDateOnlyInput(String(req.body.ReservationDate));
        const jsDay = reserveDate.getUTCDay(); // 0=domingo, 1=lunes, ..., 6=sábado
        const scheduleDay = jsDay === 0 ? 7 : jsDay; // Convertir a 1=lunes, 7=domingo

        const daySchedule = schedule.find(s => s.day === scheduleDay);
        if (!daySchedule || daySchedule.open === null || daySchedule.close === null) {
          throw new Error('El negocio está cerrado ese día.');
        }

        // Validar que la hora esté dentro del horario
        const [reserveH, reserveM] = value.split(':').map(Number);
        const [openH, openM] = daySchedule.open.split(':').map(Number);
        const [closeH, closeM] = daySchedule.close.split(':').map(Number);

        const reserveMinutes = reserveH * 60 + reserveM;
        const openMinutes = openH * 60 + openM;
        const closeMinutes = closeH * 60 + closeM;

        if (closeMinutes < openMinutes) {
          // Horario que cruza medianoche (ej: 08:00 - 02:00)
          if (reserveMinutes < openMinutes && reserveMinutes >= closeMinutes) {
            throw new Error(`ReservationTime must be within business hours: ${daySchedule.open} - ${daySchedule.close}.`);
          }
        } else {
          // Horario normal
          if (reserveMinutes < openMinutes || reserveMinutes >= closeMinutes) {
            throw new Error(`ReservationTime must be within business hours: ${daySchedule.open} - ${daySchedule.close}.`);
          }
        }

        return true;
      }
    }
  },
  pitch: {
    notEmpty: { errorMessage: 'Must specify a pitch.' },
    custom: {
      options: async (value:number) => {
        const pitch = await em.findOne(Pitch, { id: value });
        if (!pitch) {
          throw new Error('Could not find a pitch');
        }
        return true;
      },
    },
  },
  user: {
    notEmpty: { errorMessage: 'Must specify a user.' },
    custom: {
      options: async (value:number) => {
        const user = await em.findOne(User, { id: value });
        if (!user) {
          throw new Error('Could not find a user');
        }
        return true;
      },
    },
  },
  status: {
    notEmpty: { errorMessage: 'Must specify a status.' },
    isIn: {
      options: [STATUS_VALUES],
      errorMessage: 'Status must be: ' + STATUS_VALUES,
    },
  },
  userCouponId: {
    optional: { options: { nullable: true } },
    isInt: { errorMessage: 'userCouponId must be an integer' },
    toInt: true,
  },
};

/**
 * Regla: la fecha/hora de una reserva debe ser futura.
 * Devuelve el mensaje de error correspondiente, o `null` si el slot es válido.
 */
export function reservationDateTimeError(
  ReservationDate: string,
  ReservationTime: string
): string | null {
  try {
    // La fecha/hora se interpreta como hora de pared de Argentina (UTC-3) y se
    // compara contra el instante actual en UTC.
    const reservationInstant = businessWallClockToInstant(ReservationDate, ReservationTime);

    if (Number.isNaN(reservationInstant.getTime())) {
      return 'Fecha u hora inválida';
    }

    if (reservationInstant <= new Date()) {
      return 'El horario de reserva ya pasó. Por favor seleccioná una fecha y hora futuras.';
    }

    return null;
  } catch (error) {
    return 'Fecha u hora inválida';
  }
}

export const validateDateTime = (req: Request, res: Response, next: NextFunction) => {
    const { ReservationDate, ReservationTime } = req.body;
    
    if (!ReservationDate || !ReservationTime) {
        next();
        return;
    }
    
    const error = reservationDateTimeError(String(ReservationDate), String(ReservationTime));
    if (error) {
        res.status(400).json({ message: error });
        return;
    }
    
    next();
};

async function findAll(req: Request, res: Response, next: NextFunction) {
  try {
    const reservations = await repository.findAll();
    res.send({ data: reservations.map(serializeReservation) });
  } catch (e) {
    next(e);
  }
}

/**
 * Resumen seguro de un `Payment` para el listado de reservas del usuario.
 *
 * Se evita serializar la entidad completa: `rawPayload` contiene la respuesta
 * cruda de MercadoPago y no forma parte del contrato del listado (el detalle
 * completo se expone solo en los endpoints de pago).
 */
function serializePaymentSummary(payment: Payment) {
  return {
    id: payment.id,
    type: payment.type,
    status: payment.status,
    amount: Number(payment.amount),
    currency: payment.currency,
    preferenceId: payment.preferenceId ?? null,
    paymentId: payment.paymentId ?? null,
    statusDetail: payment.statusDetail ?? null,
    paidAt: payment.paidAt ?? null,
    createdAt: payment.createdAt,
    updatedAt: payment.updatedAt ?? null,
  };
}

async function findAllFromUser(req: Request, res: Response, next: NextFunction) {
  try {
    // Fork por request: evita devolver `Payment`/`Reservation` cacheados en el
    // identity map del EM de módulo (el estado de pago cambia por polling).
    const readEm = orm.em.fork();
    // `payments` se incluye para que el frontend pueda mostrar el indicador de
    // "Pago en proceso" (Payment.status = 'in_process') en la tarjeta.
    const reservations = await readEm.find(
      Reservation,
      { user: Number(req.params.id) },
      { populate: ['pitch.business', 'payments'] }
    );
    res.send({
      data: reservations.map((reservation) => ({
        ...serializeReservation(reservation),
        payments: reservation.payments.getItems().map(serializePaymentSummary),
      })),
    });
  } catch (e) {
    next(e);
  }
}


async function findByBusiness(req: Request, res: Response, next: NextFunction) {
  try {
    const businessId = Number(req.params.businessId);

    if (!businessId) {
      res.status(400).json({ error: 'Business ID is required' });
      return;
    }

    // Read query params
    const startDateRaw = req.query.startDate;
    const endDateRaw = req.query.endDate;
    const statusRaw = req.query.status;

    const startDate = typeof startDateRaw === 'string' ? startDateRaw : undefined;
    const endDate = typeof endDateRaw === 'string' ? endDateRaw : undefined;

    let status: string | string[] | undefined;
    if (Array.isArray(statusRaw)) {
      status = statusRaw as string[];
    } else if (typeof statusRaw === 'string') {
      status = statusRaw;
    }

    // validate dates if provided
    if (startDate && Number.isNaN(Date.parse(startDate))) {
      res.status(400).json({ error: 'Invalid startDate. Use ISO format YYYY-MM-DD' });
      return;
    }
    if (endDate && Number.isNaN(Date.parse(endDate))) {
      res.status(400).json({ error: 'Invalid endDate. Use ISO format YYYY-MM-DD' });
      return;
    }

    const filters: any = {};
    if (startDate) filters.startDate = startDate;
    if (endDate) filters.endDate = endDate;
    if (status !== undefined) filters.status = status;

    const reservations = await repository.findByBusiness(businessId, Object.keys(filters).length ? filters : undefined);

    if (!reservations || reservations.length === 0) {
      res.status(404).json({ error: 'No reservations found for this business' });
      return;
    }

    res.status(200).json({ data: reservations.map(serializeReservation) });
  } catch (e) {
    next(e);
  }
}

async function findOne(req: Request, res: Response, next: NextFunction) {
  try {
    const reservation = await repository.findOne(Number.parseInt(req.params.id));
    res.send({ data: serializeReservation(reservation) });
  } catch (e) {
    next(e);
  }
}

async function add(req: Request, res: Response) {
  try {
    const sanitizedInput = (req.body.sanitizedInput ?? {}) as Record<string, any>;

    // Guard strict: req.user es opcional en Express.
    const user = (req as AuthenticatedRequest).user;
    if (!user) {
      res.status(401).send({ error: 'No autenticado' });
      return;
    }

    const userId = Number(user.id);
    const userCouponId = sanitizedInput.userCouponId as number | undefined;

    // Para ADMIN, el dueño del cupón es el usuario de la reserva, no el admin.
    const couponOwnerId = Number(sanitizedInput.user ?? userId);

    // Fork local por request: NO usar el EntityManager a nivel de módulo.
    const em = orm.em.fork();

    // 1. Precio base. Se capturan escalares ANTES de consumir/limpiar el EM.
    // populate obligatorio: sin él, pitch.business no está hidratado.
    const pitch = await em.findOne(Pitch, { id: Number(sanitizedInput.pitch) }, { populate: ['business'] });
    if (!pitch) {
      res.status(400).send({ error: 'Could not find a pitch' });
      return;
    }

    const originalAmount = round2(pitch.price);
    const depositPercentage = Number(pitch.business.reservationDepositPercentage); // fracción 0..1
    let totalAmount = originalAmount;
    let discountPercent: number | undefined;

    // 2. Si se envió userCouponId, validar y consumir el cupón.
    if (userCouponId) {
      const validacion = await couponService.validar(userCouponId, couponOwnerId, em);
      if (!validacion.valido) {
        res.status(400).send({ error: validacion.motivo });
        return;
      }

      // Usar el descuento congelado al momento de asignar, no el actual del cupón.
      // Esto garantiza que ediciones posteriores del template de bienvenida
      // no afecten cupones ya entregados.
      const discount = validacion.userCoupon?.discountAtAssignment;
      if (discount === undefined) {
        throw new Error('Cupón sin descuento congelado al asignar');
      }

      discountPercent = Number(discount);
      totalAmount = round2((originalAmount * (100 - discountPercent)) / 100);

      // Validar que el total sea > 0 (descuento < 100%).
      if (totalAmount <= 0) {
        res.status(400).send({ error: 'El descuento no puede ser del 100% o más' });
        return;
      }

      // Consumir el cupón (atómico).
      const consumo = await couponService.consumir(userCouponId, couponOwnerId, em);
      if (!consumo.exito) {
        res.status(400).send({ error: consumo.motivo });
        return;
      }

      // consumir() usa nativeUpdate y no sincroniza el identity map: limpiarlo
      // evita operar sobre entidades stale en la compensación.
      em.clear();
    }

    // 3. El depósito se calcula sobre el total con descuento.
    const depositAmount = round2(totalAmount * depositPercentage);

    // 4. Crear la reserva (se pasa la relación userCoupon, nunca userCouponId).
    const { userCouponId: _userCouponId, ...input } = sanitizedInput;
    let reservation: Reservation;
    try {
      reservation = em.create(Reservation, {
        ...input,
        user: em.getReference(User, Number(input.user)),
        pitch: em.getReference(Pitch, Number(input.pitch)),
        ReservationDate: input.ReservationDate,
        ReservationTime: input.ReservationTime,
        originalAmount,
        totalAmount,
        discountPercent,
        userCoupon: userCouponId ? em.getReference(UserCoupon, userCouponId) : null,
        depositAmount,
        status: RESERVATION_STATUS.PENDING_PAYMENT,
        paymentExpiresAt: addMinutes(new Date(), PAYMENT_HOLD_MINUTES),
        createdAt: new Date(),
      });
      // persistAndFlush() devuelve Promise<void>: nunca retorna la entidad.
      await em.persistAndFlush(reservation);
    } catch (error) {
      // COMPENSACIÓN: el insert falló y la reserva nunca se persistió, así que
      // no hay vínculo que verificar; se libera el cupón consumido.
      if (userCouponId) {
        await couponService.liberar(userCouponId, em);
      }
      throw error;
    }

    res.status(201).send({
      data: serializeReservation(reservation),
      expiresAt: reservation.paymentExpiresAt,
    });
  } catch (e: any) {
    if (isUniqueSlotViolation(e)) {
      sendSlotConflict(res);
      return;
    }
    res.status(400).send({ error: e.message });
  }
}

/** Resultado interno de `remove`: se responde recién después del commit. */
type RemoveOutcome =
  | { kind: 'not_found' }
  | { kind: 'paid' }
  | { kind: 'removed'; reservation: Reservation };

async function remove(req: Request, res: Response) {
  try {
    const reservationId = Number.parseInt(req.params.id);

    const outcome = await orm.em.transactional(async (em): Promise<RemoveOutcome> => {
      const reservation = await em.findOne(
        Reservation,
        { id: reservationId },
        { populate: ['payments', 'userCoupon'] }
      );

      if (!reservation) {
        return { kind: 'not_found' };
      }

      // Una reserva con pago aprobado no se borra: el cupón queda consumido.
      const huboPagoAprobado = reservation.payments
        .getItems()
        .some((payment) => payment.status === PaymentStatus.APPROVED);
      if (huboPagoAprobado) {
        return { kind: 'paid' };
      }

      // Capturar el vínculo ANTES de borrar: tras el remove la entidad pierde sus relaciones.
      const deletedId = reservation.id;
      const userCouponId = reservation.userCoupon?.id;

      await em.remove(reservation).flush();

      // Borrar primero, liberar después: si el DELETE falla, el cupón no se libera.
      if (userCouponId) {
        await liberarSiVinculado(deletedId, userCouponId, em);
      }

      return { kind: 'removed', reservation };
    });

    if (outcome.kind === 'not_found') {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }

    if (outcome.kind === 'paid') {
      res.status(400).json({ error: 'No se puede borrar una reserva con pago aprobado' });
      return;
    }

    res.send({
      message: "Reservation removed successfully",
      data: serializeReservation(outcome.reservation),
    });
  } catch (e: any) {
    res.status(400).send({ error: e.message });
  }
}

/** Resultado interno de `update`: se responde recién después del commit. */
type UpdateOutcome =
  | { kind: 'updated'; reservation: Reservation }
  | { kind: 'invalid'; status: number; body: Record<string, unknown> };

async function update(req: Request, res: Response) {
  try {
    const id = Number.parseInt(req.params.id);

    const outcome = await orm.em.transactional(async (em): Promise<UpdateOutcome> => {
      const reservation = await em.findOne(
        Reservation,
        { id },
        {
          populate: ['pitch.business', 'user', 'userCoupon'],
          lockMode: LockMode.PESSIMISTIC_WRITE,
        }
      );

      if (!reservation) {
        return { kind: 'invalid', status: 404, body: { error: 'Reservation not found' } };
      }

      // Los estados terminales no admiten ningún cambio.
      if (isFinalStatus(reservation.status)) {
        return {
          kind: 'invalid',
          status: 400,
          body: { error: `Cannot update a reservation in final status ${reservation.status}` },
        };
      }

      const input = { ...req.body.sanitizedInput } as Record<string, any>;
      // El cupón de una reserva es inmutable vía update: se gestiona solo en add()/flujos de liberación.
      delete input.userCouponId;
      const requestedStatus = input.status as string | undefined;

      // La cancelación tiene su propio endpoint: cancela los Payments pendientes
      // e invalida las preferencias en MercadoPago. Asignar `cancelada` por este
      // endpoint bypasearía esa lógica.
      if (requestedStatus === RESERVATION_STATUS.CANCELLED) {
        return {
          kind: 'invalid',
          status: 400,
          body: { error: 'Para cancelar una reserva use el endpoint PUT /reservations/cancel/:id' },
        };
      }

      if (requestedStatus && requestedStatus !== reservation.status) {
        // Marcar `ausente` desde `listo_pagar` es una decisión del negocio:
        // solo OWNER/ADMIN pueden declarar que el cliente no se presentó.
        if (
          reservation.status === RESERVATION_STATUS.READY_TO_PAY &&
          requestedStatus === RESERVATION_STATUS.ABSENT
        ) {
          const role = (req as AuthenticatedRequest).user?.category;
          if (role !== Roles.OWNER && role !== Roles.ADMIN) {
            return { kind: 'invalid', status: 403, body: { error: ABSENT_MARK_ERROR } };
          }
        }

        // Los estados de pago solo los mueve el polling de Mercado Pago.
        if (PAYMENT_MANAGED_STATUSES.includes(requestedStatus)) {
          return { kind: 'invalid', status: 400, body: { error: PAYMENT_TRANSITION_ERROR } };
        }

        if (!isValidTransition(reservation.status, requestedStatus)) {
          return {
            kind: 'invalid',
            status: 400,
            body: { error: `Cannot change status from ${reservation.status} to ${requestedStatus}` },
          };
        }
      } else {
        delete input.status;
      }

      // El usuario de la reserva es inmutable: la reserva pertenece a un cliente concreto.
      if (input.user !== undefined && Number(input.user) !== Number(reservation.user?.id)) {
        return {
          kind: 'invalid',
          status: 400,
          body: { error: 'Cannot change the user of a reservation' },
        };
      }
      delete input.user;

      const changesDate =
        input.ReservationDate !== undefined &&
        toDateOnlyString(input.ReservationDate) !== toDateOnlyString(reservation.ReservationDate);
      const changesTime =
        input.ReservationTime !== undefined &&
        toTimeOnlyString(input.ReservationTime) !== toTimeOnlyString(reservation.ReservationTime);
      const changesPitch =
        input.pitch !== undefined &&
        reservation.pitch?.id !== undefined &&
        Number(input.pitch) !== Number(reservation.pitch.id);
      const changesSlot = changesDate || changesTime || changesPitch;

      // El descuento del cupón está atado al precio original: cambiar de cancha
      // obligaría a recalcular los montos sin poder revalidar el cupón.
      if (reservation.userCoupon && changesPitch) {
        return {
          kind: 'invalid',
          status: 400,
          body: { error: 'No se puede cambiar la cancha de una reserva con cupón aplicado' },
        };
      }

      // Cambiar la cancha es una decisión de plataforma: solo ADMIN.
      if (changesPitch && (req as AuthenticatedRequest).user?.category !== Roles.ADMIN) {
        return { kind: 'invalid', status: 403, body: { error: 'Only system admin can change pitch' } };
      }

      // Con la seña paga el slot queda bloqueado: solo se admite cambiar `status`.
      // Se ignoran los campos de slot reenviados sin cambios (el PUT exige el objeto completo).
      if (
        changesSlot &&
        (reservation.status === RESERVATION_STATUS.CONFIRMED ||
          reservation.status === RESERVATION_STATUS.IN_PROGRESS)
      ) {
        const statusLabel =
          reservation.status === RESERVATION_STATUS.IN_PROGRESS ? 'in progress' : 'confirmed';
        return {
          kind: 'invalid',
          status: 400,
          body: {
            error: `Cannot modify date, time, pitch or user while the reservation is ${statusLabel}`,
          },
        };
      }

      if (!changesSlot) {
        ['ReservationDate', 'ReservationTime', 'pitch'].forEach((field) => delete input[field]);
      }

      // Una reserva no puede mudarse a una cancha de otro negocio.
      if (changesPitch) {
        const targetPitch = await em.findOne(
          Pitch,
          { id: Number(input.pitch) },
          { populate: ['business'] }
        );

        if (!targetPitch) {
          return { kind: 'invalid', status: 400, body: { error: 'Could not find a pitch' } };
        }

        if (Number(targetPitch.business.id) !== Number(reservation.pitch.business.id)) {
          return {
            kind: 'invalid',
            status: 400,
            body: { error: 'Cannot move a reservation to a pitch from another business' },
          };
        }

        // El negocio destino debe estar habilitado para recibir reservas.
        const inactiveError = pitchBusinessInactiveError(targetPitch);
        if (inactiveError) {
          return { kind: 'invalid', status: 400, body: { error: inactiveError } };
        }

        // Mientras no haya pago, los montos dependen de la cancha: recalcular.
        // (Si hay cupón, el cambio de cancha ya fue rechazado arriba.)
        if (reservation.status === RESERVATION_STATUS.PENDING_PAYMENT) {
          const totalAmount = Math.round(Number(targetPitch.price) * 100) / 100;
          const depositPercentage = Number(targetPitch.business.reservationDepositPercentage); // fracción 0..1
          reservation.totalAmount = totalAmount;
          reservation.depositAmount = Math.round(totalAmount * depositPercentage * 100) / 100;
        }
      }

      // Solo se exige fecha/hora futura cuando el slot realmente cambia: marcar
      // `en curso` o `completada` sobre una reserva cuya fecha ya pasó es legítimo.
      if (changesDate || changesTime) {
        const nextDate = toDateOnlyString(input.ReservationDate ?? reservation.ReservationDate);
        const nextTime = toTimeOnlyString(input.ReservationTime ?? reservation.ReservationTime);
        const dateTimeError = reservationDateTimeError(nextDate, nextTime);

        if (dateTimeError) {
          return { kind: 'invalid', status: 400, body: { message: dateTimeError } };
        }
      }

      const effectiveStatus = (input.status as string | undefined) ?? reservation.status;
      if (input.pitchRating !== undefined) {
        // Solo la transición `en curso` -> `completada` habilita la calificación.
        const isCompletingTransition =
          reservation.status === RESERVATION_STATUS.IN_PROGRESS &&
          effectiveStatus === RESERVATION_STATUS.COMPLETED;

        if (!isCompletingTransition) {
          return {
            kind: 'invalid',
            status: 400,
            body: { error: 'pitchRating can only be set on completed reservations' },
          };
        }
      }

      em.assign(reservation, input);
      await em.flush();

      // Si la reserva terminó en un estado que libera el slot, devolver el cupón.
      const finalStatus = (input.status as string | undefined) ?? reservation.status;
      if (
        finalStatus === RESERVATION_STATUS.EXPIRED ||
        finalStatus === RESERVATION_STATUS.PAYMENT_REJECTED
      ) {
        await liberarSiVinculado(reservation.id, reservation.userCoupon?.id, em);
      }

      return { kind: 'updated', reservation };
    });

    if (outcome.kind === 'invalid') {
      res.status(outcome.status).json(outcome.body);
      return;
    }

    res.send({
      message: "Reservation updated successfully",
      data: serializeReservation(outcome.reservation),
    });
  } catch (e: any) {
    if (isUniqueSlotViolation(e)) {
      sendSlotConflict(res);
      return;
    }
    res.status(400).send({ error: e.message });
  }
}

async function findOccupiedSlotsByPitch(req: Request, res: Response, next: NextFunction) {
  try {
    const pitchId = Number(req.params.pitchId);
    const occupiedSlots = await repository.findOccupiedSlotsByPitch(pitchId);
    res.status(200).json({ data: occupiedSlots.map(serializeReservationSlots) });
  } catch (e) {
    next(e);
  }
}

/** Resultado interno de `cancel`: se responde recién después del commit. */
type CancelOutcome =
  | { kind: 'not_found' }
  | { kind: 'invalid_state'; status: string }
  | { kind: 'in_process' }
  | {
      kind: 'cancelled';
      reservation: Reservation;
      cancelledPayments: number;
      preferenceIds: string[];
    };

/**
 * Invalida en MercadoPago las preferencias de los pagos cancelados.
 *
 * Best-effort y posterior al commit: si MP falla (credenciales, red, 404) la
 * reserva igual queda cancelada en la DB. `cancelPreference` no lanza, pero se
 * usa `Promise.allSettled` como red de seguridad ante errores inesperados.
 */
async function invalidatePreferenceIds(preferenceIds: readonly string[]): Promise<void> {
  if (preferenceIds.length === 0) return;

  const results = await Promise.allSettled(
    preferenceIds.map((preferenceId) => mercadoPagoService.cancelPreference(preferenceId))
  );

  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      const reason =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      console.warn(
        `[cancel] No se pudo invalidar la preferencia ${preferenceIds[index]}: ${reason}`
      );
    }
  });
}

/**
 * Cancela una reserva y todos sus `Payment` pendientes en una única
 * transacción con `PESSIMISTIC_WRITE` sobre la reserva.
 *
 * El lock sobre `Reservation` es el mismo punto de serialización que usan
 * `reconcileAndTransition` (Fase 1) y el expiry job (Fase 2), y se toma en el
 * mismo orden (Reservation primero). Así se serializa la cancelación contra la
 * reconciliación: si la reconciliación gana el lock, la reserva ya no está en
 * un estado cancelable y se rechaza; si la cancelación gana, la reconciliación
 * espera al commit y luego ve `cancelada` (RESERVATION_IN_FINAL_STATE).
 *
 * Nota: los `Payment` pendientes se cancelan en la DB dentro de la transacción.
 * Las preferencias asociadas se invalidan en MercadoPago después del commit
 * (best-effort, fuera del lock): se actualiza su ventana `expires:true` +
 * `expiration_date_from/to` a fechas pasadas para que no puedan pagarse. Si esa
 * actualización falla, la primitiva de reconciliación sigue detectando el pago
 * sobre una reserva cancelada y reporta el conflicto para revisión manual (no se
 * pierde el registro del cobro).
 *
 * Si existe un `Payment` `in_process`, la cancelación exige `force: true`
 * (body o query). Sin el flag se responde 409 `PAYMENT_IN_PROCESS` para que el
 * cliente confirme con una advertencia: liberar el slot mientras MercadoPago
 * puede acreditar el cobro implica que el usuario podría perder el pago.
 */
async function cancel(req: Request, res: Response) {
  try {
    const reservationId = Number.parseInt(req.params.id);
    const bodyForce = (req.body as { force?: unknown } | undefined)?.force;
    const queryForce = req.query?.force;
    const force =
      bodyForce === true || bodyForce === 'true' || queryForce === 'true';

    const outcome = await orm.em.transactional(async (em): Promise<CancelOutcome> => {
      // 1. FOR UPDATE sobre la reserva (mismo lock y orden que Fases 1 y 2).
      const reservation = await em.findOne(
        Reservation,
        { id: reservationId },
        {
          populate: ['payments', 'userCoupon'],
          lockMode: LockMode.PESSIMISTIC_WRITE,
        }
      );

      if (!reservation) {
        return { kind: 'not_found' };
      }

      // 2. Solo se cancela desde los estados iniciales.
      if (!CANCELLABLE_STATUSES.includes(reservation.status)) {
        console.warn(
          `[cancel] Reserva ${reservationId}: cancelación rechazada desde estado '${reservation.status}'.`
        );
        return { kind: 'invalid_state', status: reservation.status };
      }

      const payments = reservation.payments.getItems();
      const inProcessPayments = payments.filter(
        (payment) => payment.status === PaymentStatus.IN_PROCESS
      );

      // 3. Un cobro en proceso todavía puede acreditarse. Sin confirmación
      //    explícita del usuario no se libera el slot.
      if (inProcessPayments.length > 0 && !force) {
        console.warn(
          `[cancel] Reserva ${reservationId}: cancelación retenida, hay ${inProcessPayments.length} Payment(s) in_process. Requiere force:true.`
        );
        return { kind: 'in_process' };
      }

      // 4. Cancelar TODOS los pagos pending/in_process (puede haber más de uno
      //    por reintentos) antes de liberar el slot. Un pago aprobado no se
      //    toca: no hay reembolso automático.
      const paymentsToCancel = payments.filter(
        (payment) =>
          payment.status === PaymentStatus.PENDING ||
          payment.status === PaymentStatus.IN_PROCESS
      );

      const now = new Date();
      for (const payment of paymentsToCancel) {
        payment.status = PaymentStatus.CANCELLED;
        payment.statusDetail = 'Reservation cancelled';
        payment.updatedAt = now;
      }

      // Preferencias a invalidar en MercadoPago (se hace fuera de la tx).
      const preferenceIds = paymentsToCancel
        .map((payment) => payment.preferenceId)
        .filter((preferenceId): preferenceId is string => Boolean(preferenceId));

      // 5. Liberar el slot.
      const previousStatus = reservation.status;
      reservation.status = RESERVATION_STATUS.CANCELLED;

      await em.flush();

      // 6. Liberar el cupón. Dentro de esta transacción no puede existir otra
      //    reserva activa usando el cupón: esta reserva sigue bloqueada con
      //    PESSIMISTIC_WRITE hasta el commit y ninguna otra pudo tomarlo.
      const userCouponId = reservation.userCoupon?.id;
      if (userCouponId) {
        const liberacion = await couponService.liberar(userCouponId, em);
        if (!liberacion.exito) {
          console.warn(
            `[cancel] Reserva ${reservationId}: no se pudo liberar el cupón ${userCouponId} (${liberacion.motivo}).`
          );
        }
      }

      const paymentIds = paymentsToCancel.map((payment) => payment.id).join(', ') || 'ninguno';
      console.log(
        `[cancel] Reserva ${reservationId} cancelada (estado previo: ${previousStatus}). ` +
          `Payments pending/in_process cancelados: ${paymentsToCancel.length} (ids: ${paymentIds}).`
      );

      return {
        kind: 'cancelled',
        reservation,
        cancelledPayments: paymentsToCancel.length,
        preferenceIds,
      };
    });

    // 6. Responder solo con la transacción ya commiteada.
    if (outcome.kind === 'not_found') {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }

    if (outcome.kind === 'invalid_state') {
      res.status(400).json({
        error: `Cannot cancel reservation in status ${outcome.status}`,
      });
      return;
    }

    if (outcome.kind === 'in_process') {
      res.status(409).json({
        code: 'PAYMENT_IN_PROCESS',
        error:
          'La reserva tiene un pago en proceso. Si cancelás ahora, el horario se libera y el pago puede perderse. Confirmá con force:true para cancelar de todas formas.',
      });
      return;
    }

    // 7. Invalidar preferencias en MP (best-effort, ya commiteado).
    await invalidatePreferenceIds(outcome.preferenceIds);

    res.send({
      message: 'Reservation canceled successfully',
      data: serializeReservation(outcome.reservation),
      cancelledPayments: outcome.cancelledPayments,
    });
  } catch (e: any) {
    res.status(400).send({ error: e.message });
  }
}

/** Resultado interno de `confirm`: se responde recién después del commit. */
type ConfirmOutcome =
  | { kind: 'confirmed'; reservation: Reservation }
  | { kind: 'expired' }
  | { kind: 'error'; status: number; body: Record<string, unknown> };

/**
 * Confirmación manual del hold de pago — SOLO ADMIN (herramienta de testing).
 *
 * En producción la transición `pendiente_pago` -> `confirmada` la ejecuta el
 * polling de MercadoPago (`/payments/check`). Este endpoint existe únicamente para que un ADMIN
 * pueda forzarla manualmente en pruebas; se valida el rol también acá como
 * defensa en profundidad (el router ya lo restringe).
 */
async function confirm(req: Request, res: Response) {
  try {
    if ((req as AuthenticatedRequest).user?.category !== Roles.ADMIN) {
      res.status(403).json({ error: 'Only system admin can confirm a reservation manually' });
      return;
    }

    const reservationId = Number.parseInt(req.params.id);

    const outcome = await orm.em.transactional(async (em): Promise<ConfirmOutcome> => {
      const reservation = await em.findOne(
        Reservation,
        { id: reservationId },
        { populate: ['userCoupon'] }
      );

      if (!reservation) {
        return { kind: 'error', status: 404, body: { error: 'Reservation not found' } };
      }

      if (reservation.status === RESERVATION_STATUS.EXPIRED) {
        return { kind: 'expired' };
      }

      if (reservation.status !== RESERVATION_STATUS.PENDING_PAYMENT) {
        return {
          kind: 'error',
          status: 400,
          body: { error: `Reservation cannot be confirmed from status ${reservation.status}` },
        };
      }

      if (reservation.isExpired()) {
        reservation.status = RESERVATION_STATUS.EXPIRED;
        await em.flush();
        if (reservation.userCoupon) {
          await liberarSiVinculado(reservation.id, reservation.userCoupon?.id, em);
        }
        return { kind: 'expired' };
      }

      if (!isValidTransition(reservation.status, RESERVATION_STATUS.CONFIRMED)) {
        return {
          kind: 'error',
          status: 400,
          body: {
            error: `Cannot change status from ${reservation.status} to ${RESERVATION_STATUS.CONFIRMED}`,
          },
        };
      }

      reservation.status = RESERVATION_STATUS.CONFIRMED;
      await em.flush();
      return { kind: 'confirmed', reservation };
    });

    if (outcome.kind === 'expired') {
      res.status(400).json({ error: 'Reservation expired' });
      return;
    }

    if (outcome.kind === 'error') {
      res.status(outcome.status).json(outcome.body);
      return;
    }

    res.json({ data: serializeReservation(outcome.reservation) });
  } catch (e: any) {
    res.status(400).send({ error: e.message });
  }
}

export async function rate(req: Request, res: Response, next: NextFunction) {
    try {
        const rating = Number(req.body.rating);
        
        // Validar rating
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            res.status(400).json({ message: 'Rating must be an integer between 1 and 5' });
            return;
        }

        const em = orm.em.fork();
        const reservation = await em.findOne(
            Reservation,
            { id: Number(req.params.id) },
            { populate: ['pitch.business', 'user'] }
        );

        if (!reservation) {
            res.status(404).json({ message: 'Reservation not found' });
            return;
        }

        // Validar ownership
        const userId = (req as any).user?.id;
        if (reservation.user.id !== userId && (req as any).user?.category !== 'admin') {
            res.status(403).json({ message: 'Unauthorized' });
            return;
        }

        // Validar status
        if (reservation.status !== 'completada') {
            res.status(400).json({ message: 'Can only rate completed reservations' });
            return;
        }

        // Validar que no esté ya calificada
        if (reservation.pitchRating !== null && reservation.pitchRating !== undefined) {
            res.status(400).json({ message: 'Reservation already rated' });
            return;
        }

        // Actualizar rating
        reservation.pitchRating = rating;
        await em.flush();

        // Recalcular Pitch.rating
        const pitchRepository = new PitchRepository();
        await pitchRepository.updateRating(reservation.pitch.id!);

        // Recalcular Business.averageRating
        const businessRepository = new BusinessRepository();
        await businessRepository.updateAverageRating(reservation.pitch.business.id!);

        res.json(serializeReservation(reservation));
    } catch (error) {
        next(error);
    }
}

async function triggerRemindersManually(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await checkAndSendReminders();
    res.status(200).json({ message: "Recordatorios procesados con éxito", result });
  } catch (error) {
    next(error);
  }
}

async function sendTestReminder(req: Request, res: Response, next: NextFunction) {
  try {
    const reservationId = Number(req.params.id);
    const em = orm.em.fork();
    const reservation = await em.findOne(
      Reservation,
      { id: reservationId },
      { populate: ['user', 'pitch.business'] }
    );

    if (!reservation) {
      res.status(404).json({ message: 'Reservation not found' });
      return;
    }

    const result = await mailService.sendReservationReminder(reservation);
    res.status(200).json({
      message: `Recordatorio de prueba enviado a ${reservation.user.email}`,
      result,
    });
  } catch (error) {
    next(error);
  }
}

export {
  findAll,
  findAllFromUser,
  findByBusiness,
  findOne,
  findOccupiedSlotsByPitch,
  add,
  remove,
  update,
  cancel,
  confirm,
  triggerRemindersManually,
  sendTestReminder
};

