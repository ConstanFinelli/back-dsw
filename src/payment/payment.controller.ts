import { Request, Response } from 'express';
import { EntityManager, LockMode } from '@mikro-orm/core';
import orm from '../shared/db/orm.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { Payment, PaymentStatus, PaymentType } from './payment.entities.js';
import { AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { Roles } from '../constants/roles.js';
import { isFinalStatus, RESERVATION_STATUS } from '../reservation/reservationStateMachine.js';
import { toDateOnlyString } from '../shared/utils/dateUtils.js';
import { liberarSiVinculado } from '../reservation/reservation.controller.js';
import { mailService } from '../services/mailService.js';
import {
  MercadoPagoPaymentStatus,
  mercadoPagoErrorResponse,
  mercadoPagoService,
  resolvePaymentAmount,
  selectPaymentCandidate,
} from './mercadopago.service.js';

/**
 * Endpoints de pago con MercadoPago (Checkout Pro) usando polling.
 *
 * Flujo:
 *  1. POST /deposit/:id o /balance/:id crea la preferencia y devuelve `init_point`.
 *  2. El cliente paga en MercadoPago.
 *  3. GET /check/:id consulta la API de MP, actualiza `Payment` y transiciona
 *     la reserva de forma automática e idempotente.
 *  4. GET /status/:id devuelve el estado consolidado leyendo solo la DB.
 */

function sendError(res: Response, error: unknown): void {
  const { status, message } = mercadoPagoErrorResponse(error);
  res.status(status).json({ error: message });
}

function parseReservationId(req: Request): number | null {
  const id = Number(req.params.reservationId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Valida autenticación y que el usuario sea dueño de la reserva (o ADMIN). */
function hasReservationAccess(req: Request, reservation: Reservation): 'ok' | 'unauthenticated' | 'forbidden' {
  const user = (req as AuthenticatedRequest).user;
  if (!user) return 'unauthenticated';
  if (user.category === Roles.ADMIN) return 'ok';
  if (Number(reservation.user?.id) === Number(user.id)) return 'ok';
  return 'forbidden';
}

async function loadReservation(em: EntityManager, id: number): Promise<Reservation | null> {
  return em.findOne(
    Reservation,
    { id },
    { populate: ['user', 'pitch.business'] }
  );
}

/*
 * La ventana de ready-to-pay (cuándo una reserva 'confirmada' pasa a
 * 'listo_pagar') se evalúa exclusivamente en `reservationReadyToPayJob`, con
 * SQL sobre `reservation_date || ' ' || reservation_time`. El pago de la seña
 * NUNCA decide esa transición desde el backend de pagos: siempre confirma.
 */

function serializePayment(payment: Payment) {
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

function serializeReservation(reservation: Reservation) {
  return {
    id: reservation.id,
    status: reservation.status,
    ReservationDate: toDateOnlyString(reservation.ReservationDate),
    ReservationTime: reservation.ReservationTime,
    pitchId: reservation.pitch?.id ?? null,
    totalAmount:
      reservation.totalAmount !== undefined && reservation.totalAmount !== null
        ? Number(reservation.totalAmount)
        : null,
    depositAmount:
      reservation.depositAmount !== undefined && reservation.depositAmount !== null
        ? Number(reservation.depositAmount)
        : null,
    paymentExpiresAt: reservation.paymentExpiresAt ?? null,
  };
}

/** Lee el estado consolidado desde la DB (nunca llama a MercadoPago). */
async function buildStatusSnapshot(reservationId: number) {
  const readEm = orm.em.fork();
  const reservation = await readEm.findOneOrFail(
    Reservation,
    { id: reservationId },
    { populate: ['pitch'] }
  );
  const payments = await readEm.find(
    Payment,
    { reservation: reservationId },
    { orderBy: { createdAt: 'asc' } }
  );

  return {
    reservation: serializeReservation(reservation),
    payments: payments.map(serializePayment),
  };
}

/**
 * Crea (o reutiliza) una preferencia para el tipo de pago solicitado.
 * Reutilizar evita acumular `Payment` pendientes si el usuario reintenta.
 */
async function respondWithPreference(
  em: EntityManager,
  res: Response,
  reservation: Reservation,
  type: PaymentType
): Promise<void> {
  const reservationId = reservation.id!;

  const approved = await em.findOne(Payment, {
    reservation: reservationId,
    type,
    status: PaymentStatus.APPROVED,
  });

  if (approved) {
    res.status(409).json({
      error:
        type === PaymentType.DEPOSIT
          ? 'La seña de esta reserva ya fue abonada.'
          : 'El resto de esta reserva ya fue abonado.',
    });
    return;
  }

  // Un pago en estado conflictivo requiere intervención manual: no se ofrece
  // una nueva preferencia (podría duplicar el cobro mientras se revisa).
  const conflict = await em.findOne(Payment, {
    reservation: reservationId,
    type,
    status: PaymentStatus.CONFLICT,
  });

  if (conflict) {
    res.status(409).json({
      code: 'PAYMENT_CONFLICT',
      error:
        type === PaymentType.DEPOSIT
          ? 'El pago de la seña de esta reserva tiene un conflicto pendiente de resolución. Contactá a soporte.'
          : 'El pago del resto de esta reserva tiene un conflicto pendiente de resolución. Contactá a soporte.',
    });
    return;
  }

  // Un pago en proceso todavía puede acreditarse: no se crea otra preferencia
  // (sería un segundo cobro sobre la misma reserva). El usuario debe esperar a
  // que MercadoPago resuelva el cobro iniciado.
  const inProcess = await em.findOne(Payment, {
    reservation: reservationId,
    type,
    status: PaymentStatus.IN_PROCESS,
  });

  if (inProcess) {
    res.status(409).json({
      code: 'PAYMENT_IN_PROCESS',
      error:
        type === PaymentType.DEPOSIT
          ? 'La seña de esta reserva está en proceso de pago. Esperá a que MercadoPago confirme el cobro.'
          : 'El pago del resto de esta reserva está en proceso. Esperá a que MercadoPago confirme el cobro.',
    });
    return;
  }

  const pending = await em.findOne(
    Payment,
    { reservation: reservationId, type, status: PaymentStatus.PENDING },
    { orderBy: { createdAt: 'desc' } }
  );

  if (pending?.preferenceId) {
    const existingPreference = await mercadoPagoService.getPreference(pending.preferenceId);
    if (existingPreference) {
      res.status(200).json({
        init_point: existingPreference.init_point,
        sandbox_init_point: existingPreference.sandbox_init_point ?? null,
        preference_id: existingPreference.preference_id,
        payment_id: pending.id,
        reused: true,
      });
      return;
    }

    // La preferencia ya no existe en MP: se descarta y se crea una nueva.
    pending.status = PaymentStatus.CANCELLED;
    pending.statusDetail = 'Preference not found in MercadoPago';
    await em.flush();
  }

  const amount = resolvePaymentAmount(reservation, type);
  const preference = await mercadoPagoService.createPreference(reservation, type);

  const payment = em.create(Payment, {
    reservation,
    type,
    amount,
    currency: 'ARS',
    status: PaymentStatus.PENDING,
    preferenceId: preference.preference_id,
    createdAt: new Date(),
  });
  await em.flush();

  res.status(201).json({
    init_point: preference.init_point,
    sandbox_init_point: preference.sandbox_init_point ?? null,
    preference_id: preference.preference_id,
    payment_id: payment.id,
    reused: false,
  });
}

/** POST /api/payments/deposit/:reservationId */
export async function createDepositPreference(req: Request, res: Response): Promise<void> {
  try {
    const reservationId = parseReservationId(req);
    if (reservationId === null) {
      res.status(400).json({ error: 'reservationId inválido.' });
      return;
    }

    const em = orm.em.fork();
    const reservation = await loadReservation(em, reservationId);

    if (!reservation) {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }

    const access = hasReservationAccess(req, reservation);
    if (access === 'unauthenticated') {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (access === 'forbidden') {
      res.status(403).json({ error: 'Forbidden. Not reservation owner' });
      return;
    }

    if (reservation.status !== RESERVATION_STATUS.PENDING_PAYMENT) {
      res.status(400).json({
        error: `La reserva no está pendiente de pago (estado actual: ${reservation.status}).`,
      });
      return;
    }

    if (reservation.isExpired()) {
      res.status(400).json({ error: 'El plazo para pagar la seña expiró.' });
      return;
    }

    await respondWithPreference(em, res, reservation, PaymentType.DEPOSIT);
  } catch (error) {
    sendError(res, error);
  }
}

/** POST /api/payments/balance/:reservationId */
export async function createBalancePreference(req: Request, res: Response): Promise<void> {
  try {
    const reservationId = parseReservationId(req);
    if (reservationId === null) {
      res.status(400).json({ error: 'reservationId inválido.' });
      return;
    }

    const em = orm.em.fork();
    const reservation = await loadReservation(em, reservationId);

    if (!reservation) {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }

    const access = hasReservationAccess(req, reservation);
    if (access === 'unauthenticated') {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (access === 'forbidden') {
      res.status(403).json({ error: 'Forbidden. Not reservation owner' });
      return;
    }

    if (reservation.status !== RESERVATION_STATUS.READY_TO_PAY) {
      res.status(400).json({
        error: `El resto solo es pagable desde estado ${RESERVATION_STATUS.READY_TO_PAY} (estado actual: ${reservation.status}).`,
      });
      return;
    }

    await respondWithPreference(em, res, reservation, PaymentType.BALANCE);
  } catch (error) {
    sendError(res, error);
  }
}

/**
 * Estado que MP informa para un pago, ya normalizado por `mercadopago.service`.
 * `pending` se acepta en la primitiva aunque el flujo de polling no lo use.
 */
export type MercadoPagoDecision = 'approved' | 'rejected' | 'pending' | 'cancelled' | 'in_process';

export interface ReconcileResult {
  success: boolean;
  conflict?: string;
}

/**
 * Resultado interno de la transacción de reconciliación. Además del
 * `ReconcileResult` público, transporta los datos del pago cuando la seña
 * pasó a `confirmada` en esta misma transacción. Se consume FUERA de la
 * transacción (post-commit) para disparar el correo de confirmación.
 */
interface ReconcileOutcome extends ReconcileResult {
  appliedDeposit?: {
    amount: number;
    paidAt: Date | null;
  };
}

/** Datos de auditoría que vienen dentro del payload crudo de MP (`remote.raw`). */
interface PaymentPayloadMetadata {
  paidAt?: Date;
  mpPaymentId?: string;
  statusDetail?: string;
}

function paymentMetadataFromPayload(mpPayload: unknown): PaymentPayloadMetadata {
  if (!mpPayload || typeof mpPayload !== 'object') return {};
  const raw = mpPayload as Record<string, unknown>;
  const metadata: PaymentPayloadMetadata = {};

  if (typeof raw.date_approved === 'string') {
    const paidAt = new Date(raw.date_approved);
    if (!Number.isNaN(paidAt.getTime())) metadata.paidAt = paidAt;
  }
  if (typeof raw.id === 'string' || typeof raw.id === 'number') {
    metadata.mpPaymentId = String(raw.id);
  }
  if (typeof raw.status_detail === 'string') {
    metadata.statusDetail = raw.status_detail;
  }

  return metadata;
}

/** Campos del payload crudo de MP que se validan antes de aceptar un cobro. */
interface PaymentFinancials {
  transactionAmount: unknown;
  currencyId: unknown;
  externalReference: unknown;
}

function paymentFinancialsFromPayload(mpPayload: unknown): PaymentFinancials {
  if (!mpPayload || typeof mpPayload !== 'object') {
    return { transactionAmount: undefined, currencyId: undefined, externalReference: undefined };
  }
  const raw = mpPayload as Record<string, unknown>;
  return {
    transactionAmount: raw.transaction_amount,
    currencyId: raw.currency_id,
    externalReference: raw.external_reference,
  };
}

/**
 * Tolerancia de comparación de montos (±1 centavo por redondeo de MercadoPago).
 * Se compara en centavos (enteros) para evitar errores de punto flotante.
 */
const AMOUNT_TOLERANCE_CENTS = 1;

interface FinancialValidationResult {
  ok: boolean;
  financials: PaymentFinancials;
}

/**
 * Valida un cobro aprobado de MercadoPago contra el `Payment` local:
 *  - monto: `transaction_amount` debe coincidir con `payment.amount` (±1 centavo);
 *  - moneda: `currency_id` debe ser 'ARS';
 *  - referencia: `external_reference` debe ser el id de la reserva.
 *
 * Si alguna condición falla, el cobro no puede aplicarse a la reserva.
 */
function validateApprovedPayment(
  reservationId: number,
  payment: Payment,
  mpPayload: unknown
): FinancialValidationResult {
  const financials = paymentFinancialsFromPayload(mpPayload);
  const expectedAmount = Number(payment.amount);
  const receivedAmount = financials.transactionAmount;

  // Comparar en centavos para evitar errores de punto flotante con montos grandes.
  // Tolerancia de ±1 centavo (ej: 26000.005 → 26000.01 es aceptado).
  const amountOk =
    typeof receivedAmount === 'number' &&
    Number.isFinite(receivedAmount) &&
    Math.abs(Math.round(receivedAmount * 100) - Math.round(expectedAmount * 100)) <=
      AMOUNT_TOLERANCE_CENTS;
  const currencyOk = financials.currencyId === 'ARS';
  const referenceOk = String(financials.externalReference) === String(reservationId);

  return { ok: amountOk && currencyOk && referenceOk, financials };
}

function toLocalPaymentStatus(mpStatus: MercadoPagoDecision): PaymentStatus {
  if (mpStatus === 'approved') return PaymentStatus.APPROVED;
  if (mpStatus === 'rejected') return PaymentStatus.REJECTED;
  if (mpStatus === 'cancelled') return PaymentStatus.CANCELLED;
  if (mpStatus === 'in_process') return PaymentStatus.IN_PROCESS;
  return PaymentStatus.PENDING;
}

type TransitionOutcome = 'applied' | 'already_applied' | 'invalid';

/**
 * Aplica sobre la reserva (ya lockeada) la transición que habilita un pago
 * aprobado. `already_applied` cubre la reconciliación idempotente: el pago se
 * registró pero el proceso murió antes de mover la reserva, o el polling se
 * repite después de aplicada.
 *
 * La seña SIEMPRE lleva la reserva a `confirmada`: el paso a `listo_pagar` es
 * responsabilidad exclusiva de `reservationReadyToPayJob`. El UPDATE se emite
 * dentro de la transacción con la fila ya lockeada.
 */
function applyApprovedTransition(reservation: Reservation, payment: Payment): TransitionOutcome {
  if (payment.type === PaymentType.DEPOSIT) {
    if (reservation.status === RESERVATION_STATUS.PENDING_PAYMENT) {
      reservation.status = RESERVATION_STATUS.CONFIRMED;
      return 'applied';
    }
    if (
      reservation.status === RESERVATION_STATUS.CONFIRMED ||
      reservation.status === RESERVATION_STATUS.READY_TO_PAY
    ) {
      return 'already_applied';
    }
    return 'invalid';
  }

  if (reservation.status === RESERVATION_STATUS.READY_TO_PAY) {
    reservation.status = RESERVATION_STATUS.IN_PROGRESS;
    return 'applied';
  }
  return 'invalid';
}

/**
 * Recarga la reserva ya commiteada y dispara el correo de confirmación.
 *
 * Best-effort: cualquier fallo (populate o envío) se loguea y nunca afecta la
 * respuesta HTTP ni reintenta el envío.
 */
async function sendReservationConfirmationAfterCommit(
  reservationId: number,
  payment: { amount: number; paidAt: Date | null }
): Promise<void> {
  const readEm = orm.em.fork();
  const reservation = await readEm.findOne(
    Reservation,
    { id: reservationId },
    {
      populate: [
        'user',
        'pitch.business',
        'pitch.business.locality',
        'userCoupon.coupon',
      ],
    }
  );

  if (!reservation) {
    console.error(
      `[payment] No se encontró la reserva ${reservationId} para enviar la confirmación por correo.`
    );
    return;
  }

  await mailService.sendReservationConfirmation(reservation, payment);
}

/**
 * Reconcilia un pago de MercadoPago con su reserva en una única transacción.
 *
 * Pre:  reserva y payment existen; la reserva no está en estado final ni
 *       IN_PROGRESS; un payment APPROVED no se degrada a un estado no aprobado.
 * Post: el `Payment` refleja `mpStatus` y la reserva transiciona solo si el
 *       cobro es válido. Idempotente ante reintentos con el mismo `paymentId`.
 *
 * `PESSIMISTIC_WRITE` serializa contra el polling y los expiry jobs: quien
 * pierde el lock reevalúa el estado ya actualizado. Devuelve `{ success,
 * conflict? }` en vez de lanzar; los conflictos previos al `flush` hacen
 * rollback sin tocar filas, salvo los dos casos que persisten el cobro real:
 *  - Validación financiera fallida: `Payment` → CONFLICT + payload crudo, la
 *    reserva no se toca (`PAYMENT_VALIDATION_FAILED`).
 *  - Cobro aprobado sin transición posible: se persiste igual
 *    (`INVALID_TRANSITION_PERSISTED`) para conciliación manual.
 */
export async function reconcileAndTransition(
  reservationId: number,
  paymentId: number,
  mpStatus: MercadoPagoDecision,
  mpPayload: unknown
): Promise<ReconcileResult> {
  const outcome = await orm.em.transactional(async (em): Promise<ReconcileOutcome> => {
    // 1. FOR UPDATE sobre la reserva: punto de serialización.
    //    Orden canónico Reservation → Payment (ver paso 3). reservationExpiryJob
    //    también toma Reservation primero y ningún job toma Payment antes, así
    //    que este orden evita deadlocks entre reconciliación, polling y jobs.
    const reservation = await em.findOne(
      Reservation,
      { id: reservationId },
      {
        populate: ['userCoupon'],
        lockMode: LockMode.PESSIMISTIC_WRITE,
      }
    );

    if (!reservation) {
      return { success: false, conflict: 'RESERVATION_NOT_FOUND' };
    }

    // 2. Guard de estado: una reserva en estado final o ya en curso no admite
    //    transiciones por pago. Incluye 'en curso' (pago ya aplicado o turno
    //    arrancado) y el resto de FINAL_STATUSES de la máquina de estados.
    if (isFinalStatus(reservation.status) || reservation.status === RESERVATION_STATUS.IN_PROGRESS) {
      console.warn(
        `[reconcile] Conflicto: reserva ${reservationId} en estado '${reservation.status}', ` +
          `pago ${paymentId} (${mpStatus}) no puede transicionar. Requiere revisión manual.`
      );
      return { success: false, conflict: 'RESERVATION_IN_FINAL_STATE' };
    }

    // 3. FOR UPDATE sobre el pago: segundo en el orden canónico de locks.
    const payment = await em.findOne(
      Payment,
      { id: paymentId },
      { lockMode: LockMode.PESSIMISTIC_WRITE }
    );

    if (!payment) {
      return { success: false, conflict: 'PAYMENT_NOT_FOUND' };
    }

    const metadata = paymentMetadataFromPayload(mpPayload);

    // 4. Un pago de MP ya registrado en otra fila no se duplica (payment_id es
    //    único); se reporta para auditoría en lugar de romper la transacción.
    if (metadata.mpPaymentId) {
      const duplicate = await em.findOne(Payment, {
        paymentId: metadata.mpPaymentId,
        id: { $ne: payment.id },
      });
      if (duplicate) {
        console.warn(
          `[reconcile] Conflicto: payment_id de MP ${metadata.mpPaymentId} ya está registrado ` +
            `en el pago ${duplicate.id}; no se reaplica sobre el pago ${paymentId}.`
        );
        return { success: false, conflict: 'PAYMENT_ALREADY_RECORDED' };
      }
    }

    // 5. Idempotencia / no degradar: si el pago ya está APPROVED, repetir el
    //    polling con el mismo paymentId no lo baja de estado ni vuelve a mover
    //    la reserva (la transición previa ya quedó aplicada).
    if (payment.status === PaymentStatus.APPROVED && mpStatus !== 'approved') {
      return { success: true };
    }

    // 6. Solo puede existir un pago aprobado por (reserva, tipo): índice único
    //    parcial. Si otro ya lo está, el pago de MP es un doble cobro.
    if (mpStatus === 'approved') {
      const alreadyApproved = await em.findOne(Payment, {
        reservation: reservationId,
        type: payment.type,
        status: PaymentStatus.APPROVED,
        id: { $ne: payment.id },
      });
      if (alreadyApproved) {
        console.warn(
          `[reconcile] Conflicto: reserva ${reservationId} ya tiene un pago '${payment.type}' ` +
            `aprobado (pago ${alreadyApproved.id}); el pago ${paymentId} no se registra. Posible doble cobro en MercadoPago.`
        );
        return { success: false, conflict: 'DUPLICATE_APPROVED_PAYMENT' };
      }
    }

    // 7. Validación financiera estricta (solo cobros aprobados): el pago de MP
    //    debe coincidir en monto (tolerancia ±1 centavo), moneda (ARS) y
    //    external_reference (id de reserva) con el `Payment` local. El monto se
    //    compara en centavos (enteros) para evitar errores de punto flotante en
    //    montos grandes; MP redondea a 2 decimales y los montos llegan como
    //    float, por lo que exigir el bit exacto rechazaría cobros legítimos. Si
    //    no coincide, MP ya cobró: el pago se persiste como `conflict` con el
    //    payload crudo completo para auditoría, la reserva NO se toca y se
    //    devuelve `PAYMENT_VALIDATION_FAILED`.
    //    Un pago ya aprobado localmente no se revalida: la reconciliación
    //    idempotente (crash entre el update del pago y el de la reserva) no
    //    debe degradar un cobro ya aceptado.
    if (mpStatus === 'approved' && payment.status !== PaymentStatus.APPROVED) {
      const validation = validateApprovedPayment(reservationId, payment, mpPayload);

      if (!validation.ok) {
        console.error(
          `[payment] Validación financiera fallida para Payment ${paymentId}: ` +
            `monto esperado ${Number(payment.amount)}, recibido ${validation.financials.transactionAmount}; ` +
            `moneda esperada ARS, recibida ${validation.financials.currencyId}; ` +
            `referencia esperada ${reservationId}, recibida ${validation.financials.externalReference}`
        );

        payment.status = PaymentStatus.CONFLICT;
        payment.rawPayload = (mpPayload && typeof mpPayload === 'object'
          ? mpPayload
          : {}) as Record<string, unknown>;
        payment.updatedAt = new Date();
        if (metadata.mpPaymentId) payment.paymentId = metadata.mpPaymentId;
        if (metadata.statusDetail) payment.statusDetail = metadata.statusDetail;

        // Flush explícito antes del return: `transactional` commitea recién al
        // salir, pero el CONFLICT debe quedar persistido aunque el caller
        // reciba success=false. La reserva no se modifica en esta rama.
        await em.flush();
        return { success: false, conflict: 'PAYMENT_VALIDATION_FAILED' };
      }
    }

    // 8. Evaluar la transición antes de escribir el pago. Si un cobro aprobado
    //    no puede aplicarse sobre la reserva (p. ej. la reserva ya no está en
    //    un estado que lo espere), NO se aborta: MP ya cobró y perder el
    //    registro del Payment impediría conciliarlo. Se persiste el pago sin
    //    mover la reserva y se reporta el conflicto más abajo.
    const transitionOutcome: TransitionOutcome | undefined =
      mpStatus === 'approved' ? applyApprovedTransition(reservation, payment) : undefined;
    const approvedTransitionInvalid = transitionOutcome === 'invalid';

    if (approvedTransitionInvalid) {
      console.error(
        `[CONFLICT] COBRO MP SIN TRANSICIÓN POSIBLE - reserva ${reservationId} en estado ` +
          `${reservation.status}, payment ${metadata.mpPaymentId ?? paymentId} aprobado. ` +
          `Requiere conciliación manual.`
      );
    }

    // 9. Un pago rechazado sí tiene efecto sobre la reserva mientras siga
    //        pendiente de pago, pero depende del hold: mientras el hold siga
    //        vigente el slot se retiene (`pendiente_pago`) para que el usuario
    //        pueda reintentar; si el hold ya expiró se marca `pago_rechazado` y
    //        el slot se libera. El resto de los estados no se toca (la reserva
    //        ya fue movida por otro flujo); solo se registra el Payment.
    if (mpStatus === 'rejected') {
      if (reservation.status === RESERVATION_STATUS.PENDING_PAYMENT) {
        const holdVigente =
          !!reservation.paymentExpiresAt && new Date(reservation.paymentExpiresAt) > new Date();

        if (holdVigente) {
          console.log(
            `[PAYMENT_REJECTED] Reserva ${reservationId} con hold vigente hasta ` +
              `${reservation.paymentExpiresAt}. Slot retenido. Usuario puede reintentar.`
          );
        } else {
          reservation.status = RESERVATION_STATUS.PAYMENT_REJECTED;

          // El hold venció y la reserva termina sin pago: devolver el cupón.
          if (reservation.userCoupon) {
            await liberarSiVinculado(reservation.id, reservation.userCoupon?.id, em);
          }

          console.log(
            `[PAYMENT_REJECTED] Reserva ${reservationId} con hold expirado. ` +
              `Transicionando a pago_rechazado. Slot liberado.`
          );
        }
      } else {
        console.warn(
          `[reconcile] Pago ${paymentId} rechazado para reserva ${reservationId} en estado ` +
            `'${reservation.status}' (se esperaba '${RESERVATION_STATUS.PENDING_PAYMENT}'). ` +
            `No se transiciona la reserva.`
        );
      }
    }

    // 10. Actualizar el pago dentro de la misma transacción.
    payment.status = toLocalPaymentStatus(mpStatus);
    payment.rawPayload = (mpPayload && typeof mpPayload === 'object'
      ? mpPayload
      : {}) as Record<string, unknown>;
    payment.updatedAt = new Date();
    if (mpStatus === 'approved') {
      payment.paidAt = metadata.paidAt ?? new Date();
    }
    if (metadata.mpPaymentId) payment.paymentId = metadata.mpPaymentId;
    if (metadata.statusDetail) payment.statusDetail = metadata.statusDetail;

    // 11. flush + commit al salir de `transactional`. El pago se persiste
    //    siempre, incluso si la transición de la reserva fue inválida.
    await em.flush();

    // 12. Datos para el correo post-commit. Solo cuando la seña recién pasó a
    //     `confirmada` en esta transacción: nunca en `already_applied` (evita
    //     duplicados en polling/reintentos) ni en `invalid`.
    const appliedDeposit =
      transitionOutcome === 'applied' && payment.type === PaymentType.DEPOSIT
        ? { amount: Number(payment.amount), paidAt: payment.paidAt ?? null }
        : undefined;

    if (approvedTransitionInvalid) {
      return { success: true, conflict: 'INVALID_TRANSITION_PERSISTED', appliedDeposit };
    }

    return { success: true, appliedDeposit };
  });

  // Post-commit: el `transactional` ya resolvió, así que la reserva y el pago
  // están persistidos. El envío es best-effort y no bloquea la respuesta.
  if (outcome.appliedDeposit) {
    const paymentForEmail = outcome.appliedDeposit;
    void sendReservationConfirmationAfterCommit(reservationId, paymentForEmail).catch((error) => {
      console.error(
        `[payment] Error al enviar la confirmación por correo de la reserva ${reservationId}:`,
        error
      );
    });
  }

  return outcome;
}

/**
 * True si un `Payment` ya aprobado quedó sin aplicar sobre la reserva (crash
 * entre el update del pago y el de la reserva, o expiración concurrente).
 */
function approvedPaymentNeedsReconcile(reservationStatus: string, type: PaymentType): boolean {
  if (type === PaymentType.DEPOSIT) {
    return reservationStatus === RESERVATION_STATUS.PENDING_PAYMENT;
  }
  return reservationStatus === RESERVATION_STATUS.READY_TO_PAY;
}


/** GET /api/payments/check/:reservationId */
export async function checkPaymentStatus(req: Request, res: Response): Promise<void> {
  try {
    const reservationId = parseReservationId(req);
    if (reservationId === null) {
      res.status(400).json({ error: 'reservationId inválido.' });
      return;
    }

    const em = orm.em.fork();
    const reservation = await loadReservation(em, reservationId);

    if (!reservation) {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }

    const access = hasReservationAccess(req, reservation);
    if (access === 'unauthenticated') {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (access === 'forbidden') {
      res.status(403).json({ error: 'Forbidden. Not reservation owner' });
      return;
    }

    const payments = await em.find(
      Payment,
      { reservation: reservationId },
      { orderBy: { createdAt: 'asc' } }
    );

    // Reconciliación idempotente: si un pago quedó aprobado pero el proceso
    // se interrumpió antes de transicionar la reserva, se aplica acá con la
    // primitiva atómica (lock pesimista + transacción).
    for (const payment of payments) {
      if (payment.status !== PaymentStatus.APPROVED) continue;
      if (!approvedPaymentNeedsReconcile(reservation.status, payment.type)) continue;

      await reconcileAndTransition(
        reservationId,
        payment.id,
        'approved',
        payment.rawPayload
      );
    }

    for (const payment of payments) {
      if (
        payment.status !== PaymentStatus.PENDING &&
        payment.status !== PaymentStatus.IN_PROCESS
      ) {
        continue;
      }
      const match = { amount: Number(payment.amount), type: payment.type };

      // Un error de red/credenciales de MP burbujea al catch → 502/503 vía
      // sendError: el Payment local queda intacto y el próximo poll reintenta.
      let remote: MercadoPagoPaymentStatus | null = null;
      if (payment.preferenceId) {
        remote = await mercadoPagoService.getPaymentStatus(payment.preferenceId, match);
      } else {
        // Fallback: reservas pagadas sin preferenceId guardado. El scoring
        // pondera tipo y monto, prefiere `approved` y el más reciente; ante
        // ambigüedad devuelve null antes que aprobar la etapa equivocada
        // (seña vs. resto comparten external_reference).
        const candidates = await mercadoPagoService.getPaymentByExternalReference(reservationId);
        remote = selectPaymentCandidate(candidates, match);
      }

      // Sin candidato compatible: sigue en su estado y se reintenta en el próximo poll.
      if (!remote) continue;

      if (remote.status === 'approved') {
        await reconcileAndTransition(reservationId, payment.id, 'approved', remote.raw);
      } else if (remote.status === 'rejected' || remote.status === 'cancelled') {
        await reconcileAndTransition(reservationId, payment.id, remote.status, remote.raw);
      } else if (remote.status === 'in_process' || remote.status === 'authorized') {
        // `authorized` se promueve a `in_process`: el cobro fue iniciado y el
        // usuario no debe ver el pago como pendiente (riesgo de doble pago).
        // Persiste `in_process` solo si el pago local todavía está pending:
        // nunca se degrada un `in_process` ya conocido a `pending`.
        if (payment.status === PaymentStatus.PENDING) {
          await reconcileAndTransition(reservationId, payment.id, 'in_process', remote.raw);
        }
      }
    }

    const snapshot = await buildStatusSnapshot(reservationId);
    res.status(200).json({ data: snapshot });
  } catch (error) {
    sendError(res, error);
  }
}

/** GET /api/payments/status/:reservationId */
export async function getPaymentStatus(req: Request, res: Response): Promise<void> {
  try {
    const reservationId = parseReservationId(req);
    if (reservationId === null) {
      res.status(400).json({ error: 'reservationId inválido.' });
      return;
    }

    const em = orm.em.fork();
    const reservation = await loadReservation(em, reservationId);

    if (!reservation) {
      res.status(404).json({ error: 'Reservation not found' });
      return;
    }

    const access = hasReservationAccess(req, reservation);
    if (access === 'unauthenticated') {
      res.status(401).json({ error: 'Unauthenticated' });
      return;
    }
    if (access === 'forbidden') {
      res.status(403).json({ error: 'Forbidden. Not reservation owner' });
      return;
    }

    const snapshot = await buildStatusSnapshot(reservationId);
    res.status(200).json({ data: snapshot });
  } catch (error) {
    sendError(res, error);
  }
}
