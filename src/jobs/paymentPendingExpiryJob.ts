import cron from 'node-cron';
import { LockMode } from '@mikro-orm/core';
import orm from '../shared/db/orm.js';
import { Payment, PaymentStatus } from '../payment/payment.entities.js';
import { Reservation } from '../reservation/reservation.entities.js';
import {
  RESERVATION_STATUS,
  isFinalStatus,
} from '../reservation/reservationStateMachine.js';
import { liberarSiVinculado } from '../reservation/reservation.controller.js';
import {
  mercadoPagoService,
  type MercadoPagoPaymentStatus,
} from '../payment/mercadopago.service.js';
import { reconcileAndTransition } from '../payment/payment.controller.js';

/**
 * Antigüedad a partir de la cual un `Payment` pending se considera abandonado.
 * Un usuario que crea la preferencia en MercadoPago y nunca paga deja el pago
 * en `pending` indefinidamente; como `reservationExpiryJob` no expira reservas
 * con pagos activos, el slot quedaría bloqueado. Este job corta ese caso.
 */
const PENDING_PAYMENT_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Antigüedad máxima de un pago `in_process` (incluye `authorized` remoto).
 *
 * MercadoPago puede dejar un cobro en `in_process` o `authorized` (revisión,
 * medios lentos, captura pendiente).
 * Pasadas 2 horas sin resolución se considera que el cobro no va a entrar: se
 * cancela el `Payment`, se libera el slot (si la reserva seguía en
 * `pendiente_pago`) y se invalida la preferencia. Mismo criterio para seña y
 * resto, medido desde la creación del `Payment` (igual que el timeout de 1h).
 */
const IN_PROCESS_PAYMENT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * Edad mínima de un pago `in_process` para volver a consultar MercadoPago.
 *
 * Antes de los 15 minutos el cobro recién se inició y el estado remoto todavía
 * no aporta información útil; consultar en cada tick (5 min) solo agregaría
 * carga sobre la API de MP. A partir de los 15 minutos el job lo re-checkea en
 * cada ejecución hasta que se resuelva o se cumpla el timeout de 2h.
 */
const IN_PROCESS_RECHECK_MIN_AGE_MS = 15 * 60 * 1000;

/**
 * Ventana en la que se consulta MercadoPago antes de cancelar.
 *
 * Entre 1h y 24h de antigüedad el pago puede estar acreditado en MP pero no
 * reconciliado todavía por el polling (el usuario pagó y cerró la pestaña).
 * Pasadas 24h se asume que la preferencia ya expiró y se cancela directo, sin
 * gastar una llamada a la API.
 */
const MP_VERIFICATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Cantidad máxima de reconciliaciones fallidas antes de cerrar el `Payment`.
 *
 * Si `reconcileAndTransition` devuelve `success: false` (p. ej. doble cobro o
 * datos financieros inconsistentes), el job volvería a intentarlo cada 5
 * minutos hasta el timeout de 2h (≈20 ciclos). Tras este número de intentos el
 * pago se deja de reintentar: `conflict` si MP informó un cobro aprobado que no
 * se pudo aplicar, `cancelled` si MP informó un rechazo/cancelación.
 *
 * Los casos de reserva en estado final (o `en curso`) NO llegan acá: se cierran
 * en el primer intento (ver `isReconcileBlockedStatus`).
 */
const MAX_RECONCILE_ATTEMPTS = 3;

/** Motivo por el que se decidió cancelar, usado para loggear cada caso. */
type CancelDecision = 'direct-old' | 'mp-checked' | 'mp-error' | 'no-preference';

/**
 * True si la reserva no admite más transiciones por pago.
 *
 * Mismo criterio que el guard de `reconcileAndTransition`: estados terminales de
 * la máquina (`completada`, `cancelada`, `ausente`, `expirada`,
 * `pago_rechazado`) más `en curso` (el cobro ya fue aplicado o el turno
 * arrancó). Una reserva así no puede recibir un cobro aprobado ni un rechazo.
 */
function isReconcileBlockedStatus(status: string): boolean {
  return isFinalStatus(status) || status === RESERVATION_STATUS.IN_PROGRESS;
}

/**
 * Resultado interno de la evaluación de un pago dentro de la transacción.
 *
 * - `approved`: MercadoPago informa el cobro aprobado; se reconcilia fuera de
 *   la transacción (nunca se cancela).
 * - `reconcile-rejected`: un pago `in_process` (con menos de 2h) fue rechazado
 *   en MercadoPago; se reconcilia fuera de la transacción con
 *   `reconcileAndTransition`, que respeta el hold de 10 minutos de la reserva.
 * - `reconcile-cancelled`: un pago `in_process` (con menos de 2h) fue cancelado
 *   en MercadoPago. `reconcileAndTransition('cancelled')` solo actualiza el
 *   `Payment`: NO transiciona la reserva (la liberación la hace
 *   `reservationExpiryJob`).
 * - `in-process-wait`: un pago `in_process` (con menos de 2h) sigue sin
 *   resolución en MercadoPago; se espera el próximo tick sin tocar nada.
 * - `promoted`: un pago pending resultó `in_process`/`authorized` en MP; se
 *   actualiza el estado local y se deja de cancelar. El timeout de 2h aplica
 *   desde que se creó el pago.
 * - `mp-error-wait`: un pago in_process no pudo verificarse en MP; se retiene
 *   y se reintenta en el próximo tick (no se libera un slot con cobro incierto).
 * - `orphan-approved` / `orphan-rejected`: MP resolvió el cobro pero la reserva
 *   está en un estado que no admite transiciones por pago (terminal o
 *   `en curso`). El `Payment` se cierra en el acto (`conflict` / `cancelled`)
 *   para no reintentar cada 5 minutos.
 */
type ExpiryOutcome =
  | { action: 'none' }
  | {
      action: 'approved';
      paymentId: number;
      reservationId: number;
      mpPayload: Record<string, unknown>;
    }
  | {
      action: 'reconcile-rejected';
      paymentId: number;
      reservationId: number;
      mpPayload: Record<string, unknown>;
    }
  | {
      action: 'reconcile-cancelled';
      paymentId: number;
      reservationId: number;
      mpPayload: Record<string, unknown>;
    }
  | {
      action: 'in-process-wait';
      paymentId: number;
      reservationId: number;
      remoteStatus?: string;
    }
  | {
      action: 'promoted';
      paymentId: number;
      reservationId: number;
      remoteStatus?: string;
    }
  | {
      action: 'mp-error-wait';
      paymentId: number;
      reservationId: number;
      mpError: string;
    }
  | {
      action: 'orphan-approved';
      paymentId: number;
      reservationId: number;
      reservationStatus: string;
    }
  | {
      action: 'orphan-rejected';
      paymentId: number;
      reservationId: number;
      reservationStatus: string;
    }
  | {
      action: 'cancelled';
      paymentId: number;
      reservationId: number;
      preferenceId?: string;
      decision: CancelDecision;
      remoteStatus?: string;
      mpError?: string;
      expiredReservation: boolean;
    };

/**
 * Resultado de la consulta a MercadoPago realizada ANTES de la transacción.
 *
 * - `no-query`: la rama no necesita el estado remoto (sin preferencia, o
 *   pending con más de 24h que se cancela directo).
 * - `remote`: se obtuvo la respuesta (puede ser `null` si MP no encontró un
 *   pago para la preferencia).
 * - `remote-error`: la consulta falló; el tratamiento depende de la rama local.
 */
type RemotePreflight =
  | { kind: 'no-query' }
  | { kind: 'remote'; remote: MercadoPagoPaymentStatus | null }
  | { kind: 'remote-error'; message: string };

/**
 * True si la rama de decisión necesita el estado remoto de MercadoPago.
 *
 * - Sin preferencia no hay nada que consultar.
 * - Un pending de más de 24h se cancela directo (la preferencia ya expiró).
 * - Un in_process se consulta siempre: tanto el re-check (<2h) como el timeout
 *   (>2h) dependen del estado remoto.
 * - Un pending dentro de la ventana de verificación se consulta.
 */
function needsRemoteStatus(
  status: PaymentStatus,
  ageMs: number,
  preferenceId?: string
): boolean {
  if (!preferenceId) return false;
  if (status === PaymentStatus.PENDING && ageMs > MP_VERIFICATION_WINDOW_MS) {
    return false;
  }
  return true;
}

/**
 * Consulta MercadoPago FUERA de la transacción del job.
 *
 * Con los locks `PESSIMISTIC_WRITE` tomados, una API lenta (hasta ~40s)
 * bloquearía el procesamiento del resto de la cola. Dentro de la transacción se
 * revalida el estado local y se reutiliza este resultado.
 */
async function preflightRemoteStatus(
  payment: Payment,
  now: Date
): Promise<RemotePreflight> {
  const preferenceId = payment.preferenceId;
  const ageMs = now.getTime() - new Date(payment.createdAt).getTime();

  if (!preferenceId || !needsRemoteStatus(payment.status, ageMs, preferenceId)) {
    return { kind: 'no-query' };
  }

  try {
    const remote = await mercadoPagoService.getPaymentStatus(preferenceId, {
      amount: Number(payment.amount),
      type: payment.type,
    });
    return { kind: 'remote', remote };
  } catch (error) {
    return {
      kind: 'remote-error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Registra un intento de reconciliación fallido en una transacción propia.
 *
 * `reconcileAndTransition` solo informa el fallo; el `Payment` sigue en
 * pending/in_process y el próximo tick lo volvería a intentar. Se incrementa
 * `reconcileAttempts`; al llegar a `MAX_RECONCILE_ATTEMPTS` el pago se cierra:
 * `conflict` si MP cobró (approved) o `cancelled` si MP rechazó/canceló, para
 * dejar de reintentar cada 5 minutos.
 *
 * Best-effort: un error acá no debe cortar el resto de los candidatos.
 */
async function recordReconcileFailure(
  paymentId: number,
  mpStatus: 'approved' | 'rejected' | 'cancelled',
  conflictReason: string
): Promise<void> {
  try {
    const em = orm.em.fork();
    await em.transactional(async (txEm) => {
      const payment = await txEm.findOne(
        Payment,
        { id: paymentId },
        { lockMode: LockMode.PESSIMISTIC_WRITE }
      );

      if (!payment) return;
      if (
        payment.status !== PaymentStatus.PENDING &&
        payment.status !== PaymentStatus.IN_PROCESS
      ) {
        return;
      }

      payment.reconcileAttempts = (payment.reconcileAttempts ?? 0) + 1;

      if (payment.reconcileAttempts >= MAX_RECONCILE_ATTEMPTS) {
        payment.status =
          mpStatus === 'approved' ? PaymentStatus.CONFLICT : PaymentStatus.CANCELLED;
        payment.statusDetail =
          `Reconciliation failed after ${MAX_RECONCILE_ATTEMPTS} attempts: ${conflictReason}`.slice(
            0,
            255
          );
        payment.updatedAt = new Date();
        console.warn(
          `[payment-expiry] Payment ${paymentId} cerrado como '${payment.status}' tras ${MAX_RECONCILE_ATTEMPTS} intentos fallidos de reconciliación (${conflictReason}).`
        );
      }

      await txEm.flush();
    });
  } catch (error) {
    console.error(
      `[payment-expiry] No se pudo registrar el intento de reconciliación del Payment ${paymentId}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/** Evita solapamientos entre ticks del cron o entre el arranque y un tick. */
let isRunning = false;

/**
 * Cancela los `Payment` abandonados aplicando dos timeouts:
 *
 * - `pending` con más de 1 hora: se consulta MercadoPago antes de cancelar.
 *   - `approved`: NO se cancela; se reconcilia contra la reserva con
 *     `reconcileAndTransition` (fuera de la transacción del job). Si la reserva
 *     está en estado final o `en curso`, el cobro es huérfano: el pago pasa a
 *     `conflict` sin reintentar.
 *   - `in_process` / `authorized`: NO se cancela; el pago local pasa a
 *     `in_process` para que la reserva espere y el timeout de 2h se mida sobre
 *     el mismo pago.
 *   - cualquier otro estado (o `null`/sin preferencia): se cancela. En pending
 *     una preferencia de más de 24h se cancela directo, sin consultar.
 *   - error de consulta (red, credenciales, etc.): se cancela igual (fail-safe
 *     heredado del comportamiento previo).
 *
 * - `in_process` con menos de 2 horas (desde los 15 minutos): se re-checkea
 *   MercadoPago en cada tick.
 *   - `approved`: se reconcilia y NO se cancela.
 *   - `rejected`: se reconcilia fuera de la transacción con
 *     `reconcileAndTransition`, que respeta el hold de 10 min: si sigue vigente
 *     la reserva permanece en `pendiente_pago`, si venció pasa a
 *     `pago_rechazado`. Con la reserva en estado final o `en curso` el pago se
 *     marca `cancelled` sin reconciliar.
 *   - `cancelled`: se reconcilia fuera de la transacción, pero
 *     `reconcileAndTransition('cancelled')` NO transiciona la reserva: solo
 *     actualiza el `Payment`. La liberación del slot (si corresponde) la hace
 *     `reservationExpiryJob`.
 *   - `in_process` / `authorized` / `pending` / `null`: se espera el próximo
 *     tick sin tocar nada.
 *   - estado desconocido o error de consulta: se retiene y se reintenta.
 *
 * - `in_process` con más de 2 horas: se consulta MercadoPago (siempre, sin
 *   atajo por antigüedad: el estado local no permite descartar el cobro).
 *   - `approved`: se reconcilia y NO se cancela.
 *   - cualquier otra respuesta (`in_process`, `authorized`, `pending`,
 *     `rejected`, `null`): se cancela el `Payment`, se expira la reserva si
 *     seguía en `pendiente_pago` (liberando el slot y el cupón) y se invalida
 *     la preferencia. Para un pago del resto (`balance`) la reserva ya está
 *     `listo_pagar`: solo se cancela el pago para permitir reintentarlo.
 *   - error de consulta: se retiene y se reintenta en el próximo tick; sin
 *     respuesta de MP no se puede descartar un cobro en camino.
 *
 * La consulta a MercadoPago se hace FUERA de la transacción, con una lectura
 * previa sin lock de cada candidato. La decisión se toma después dentro de una
 * transacción con `PESSIMISTIC_WRITE` sobre la reserva y el pago, en el orden
 * canónico (Reservation → Payment), para serializar contra el polling y los
 * jobs de expiración. Si el polling gana el lock, el pago deja de estar
 * pending/in_process y el job no lo toca. Si entre la lectura sin lock y el
 * lock la rama vigente necesita una consulta que no se hizo, el pago se deja
 * para el próximo tick (nunca se consulta MP con el lock tomado).
 *
 * Si `reconcileAndTransition` devuelve `success: false`, se incrementa
 * `Payment.reconcileAttempts` en una transacción aparte. Al llegar a
 * `MAX_RECONCILE_ATTEMPTS` el pago se cierra (`conflict` si MP cobró,
 * `cancelled` si MP rechazó/canceló) para no reintentar cada 5 minutos.
 *
 * La invalidación de la preferencia en MercadoPago se hace fuera del lock y
 * después del commit, best-effort: si falla, el pago igual queda cancelado en
 * la DB.
 *
 * @returns cantidad de pagos efectivamente cancelados
 */
export async function expirePendingPayments(now: Date = new Date()): Promise<number> {
  if (isRunning) {
    console.log('[payment-expiry] Job already running, skipping');
    return 0;
  }

  isRunning = true;
  try {
    const em = orm.em.fork();
    const pendingCutoff = new Date(now.getTime() - PENDING_PAYMENT_TIMEOUT_MS);
    const inProcessRecheckCutoff = new Date(now.getTime() - IN_PROCESS_RECHECK_MIN_AGE_MS);

    const candidates = await em.find(
      Payment,
      {
        $or: [
          { status: PaymentStatus.PENDING, createdAt: { $lte: pendingCutoff } },
          { status: PaymentStatus.IN_PROCESS, createdAt: { $lte: inProcessRecheckCutoff } },
        ],
      },
      // Procesar primero los más antiguos: con el límite de 50, un backlog de
      // pagos recientes no debe dejar sin turno a los abandonados hace más tiempo.
      { limit: 50, orderBy: { createdAt: 'ASC' } }
    );

    let cancelledCount = 0;

    for (const candidate of candidates) {
      const candidateReservationId = candidate.reservation.id;

      // Consulta a MercadoPago FUERA de la transacción: con los locks
      // PESSIMISTIC_WRITE tomados, una API lenta bloquearía el resto de la cola.
      // Dentro de la transacción se revalida el estado y se reutiliza el
      // resultado obtenido acá.
      const preflight = await preflightRemoteStatus(candidate, now);

      // Una transacción por pago: lock del menor tiempo posible y sin bloquear
      // el cobro de otras reservas.
      const outcome = await em.transactional(async (txEm): Promise<ExpiryOutcome> => {
        // 1. FOR UPDATE sobre la reserva: primero en el orden canónico de locks
        //    (Reservation → Payment), igual que el polling y los jobs de expiración.
        const reservation = await txEm.findOne(
          Reservation,
          { id: candidateReservationId },
          { populate: ['userCoupon'], lockMode: LockMode.PESSIMISTIC_WRITE }
        );

        // 2. FOR UPDATE sobre el pago.
        const payment = await txEm.findOne(
          Payment,
          { id: candidate.id },
          { lockMode: LockMode.PESSIMISTIC_WRITE }
        );

        if (!payment) return { action: 'none' };

        // El polling pudo aprobar/rechazar/promover el pago mientras se esperaba
        // el lock. Solo se procesan pending e in_process.
        const status = payment.status;
        if (status !== PaymentStatus.PENDING && status !== PaymentStatus.IN_PROCESS) {
          return { action: 'none' };
        }

        // La antigüedad se revalida con el umbral que corresponde al estado: un
        // in_process de 5 minutos no debe procesarse al entrar por el cutoff de
        // pending, y viceversa.
        const cutoff =
          status === PaymentStatus.IN_PROCESS ? inProcessRecheckCutoff : pendingCutoff;
        if (new Date(payment.createdAt).getTime() > cutoff.getTime()) {
          return { action: 'none' };
        }

        const reservationId = payment.reservation.id;
        const preferenceId = payment.preferenceId;
        const ageMs = now.getTime() - new Date(payment.createdAt).getTime();

        // La reserva ya está lockeada (paso 1). Si está en un estado que no
        // admite transiciones por pago, reconciliar solo puede fallar y el pago
        // se reintentaría cada 5 min hasta agotar `MAX_RECONCILE_ATTEMPTS`: un
        // cobro aprobado queda huérfano (`conflict`) y un rechazo no tiene nada
        // que aplicar (`cancelled`). Se cierra en el acto y no se reintenta.
        const reservationBlocked = reservation
          ? isReconcileBlockedStatus(reservation.status)
          : false;

        const closeOrphanPayment = async (
          mpStatus: 'approved' | 'rejected'
        ): Promise<ExpiryOutcome> => {
          payment.status =
            mpStatus === 'approved' ? PaymentStatus.CONFLICT : PaymentStatus.CANCELLED;
          payment.statusDetail =
            mpStatus === 'approved'
              ? 'Reserva en estado final, cobro huérfano'
              : 'Reserva en estado final, pago rechazado';
          payment.updatedAt = new Date();
          await txEm.flush();

          return {
            action: mpStatus === 'approved' ? 'orphan-approved' : 'orphan-rejected',
            paymentId: payment.id,
            reservationId,
            reservationStatus: reservation?.status ?? 'desconocido',
          };
        };

        // La preflight se calculó con la lectura sin lock. Si el estado local
        // cambió (p. ej. el polling resolvió el pago) y la rama vigente ahora
        // necesita el estado remoto que no se consultó, se deja para el próximo
        // tick: nunca se consulta MercadoPago con el lock tomado.
        if (needsRemoteStatus(status, ageMs, preferenceId) && preflight.kind === 'no-query') {
          return { action: 'none' };
        }

        // in_process con menos de 2h: re-check en cada tick para resolver el
        // cobro lo antes posible respetando el hold de la reserva.
        if (status === PaymentStatus.IN_PROCESS && ageMs < IN_PROCESS_PAYMENT_TIMEOUT_MS) {
          if (!preferenceId) {
            // Sin preferencia no hay nada que consultar; el timeout de 2h sigue
            // aplicando. Se espera en lugar de liberar un cobro incierto.
            return { action: 'in-process-wait', paymentId: payment.id, reservationId };
          }

          if (preflight.kind === 'remote-error') {
            return {
              action: 'mp-error-wait',
              paymentId: payment.id,
              reservationId,
              mpError: preflight.message,
            };
          }

          const remote = preflight.kind === 'remote' ? preflight.remote : null;

          switch (remote?.status) {
            case 'approved':
              if (reservationBlocked) return closeOrphanPayment('approved');
              return {
                action: 'approved',
                paymentId: payment.id,
                reservationId,
                mpPayload: remote.raw,
              };
            case 'rejected':
              if (reservationBlocked) return closeOrphanPayment('rejected');
              return {
                action: 'reconcile-rejected',
                paymentId: payment.id,
                reservationId,
                mpPayload: remote.raw,
              };
            case 'cancelled':
              return {
                action: 'reconcile-cancelled',
                paymentId: payment.id,
                reservationId,
                mpPayload: remote.raw,
              };
            case 'in_process':
            case 'authorized':
            case 'pending':
              return {
                action: 'in-process-wait',
                paymentId: payment.id,
                reservationId,
                remoteStatus: remote.status,
              };
            default:
              // `null` (sin candidato en MP) o estado desconocido: se espera.
              if (remote == null) {
                return { action: 'in-process-wait', paymentId: payment.id, reservationId };
              }
              return {
                action: 'mp-error-wait',
                paymentId: payment.id,
                reservationId,
                mpError: `estado remoto inesperado: ${remote.status}`,
              };
          }
        }

        let decision: CancelDecision;
        let remoteStatus: string | undefined;
        let mpError: string | undefined;

        if (status === PaymentStatus.PENDING && ageMs > MP_VERIFICATION_WINDOW_MS) {
          // Preferencia pending vieja: ya expiró en MP, no hace falta consultar.
          decision = 'direct-old';
        } else if (!preferenceId) {
          // Sin preferencia no hay nada que consultar; se cancela igual.
          decision = 'no-preference';
        } else if (preflight.kind === 'remote-error') {
          mpError = preflight.message;

          if (status === PaymentStatus.IN_PROCESS) {
            // Sin respuesta de MP no se puede confirmar que el cobro no va a
            // entrar: se retiene y se reintenta en el próximo tick.
            return { action: 'mp-error-wait', paymentId: payment.id, reservationId, mpError };
          }

          // Fail-safe heredado: si MP no responde para un pending, se cancela.
          decision = 'mp-error';
        } else {
          const remote = preflight.kind === 'remote' ? preflight.remote : null;

          if (remote?.status === 'approved') {
            if (reservationBlocked) return closeOrphanPayment('approved');
            return {
              action: 'approved',
              paymentId: payment.id,
              reservationId,
              mpPayload: remote.raw,
            };
          }

          if (remote?.status === 'in_process' || remote?.status === 'authorized') {
            // `in_process` y `authorized` cuentan como cobro iniciado: deja de
            // ser un pending abandonado. Se persiste in_process para que
            // reservationExpiryJob espere y el timeout de 2h se mida sobre
            // este mismo Payment.
            if (status === PaymentStatus.PENDING) {
              payment.status = PaymentStatus.IN_PROCESS;
              payment.statusDetail =
                remote.status_detail?.slice(0, 255) || `MercadoPago reports ${remote.status}`;
              payment.updatedAt = new Date();
              await txEm.flush();

              return {
                action: 'promoted',
                paymentId: payment.id,
                reservationId,
                remoteStatus: remote.status,
              };
            }

            // Ya es in_process y superó las 2h: se agota el plazo igual que
            // cualquier otro estado sin acreditación y cae a la cancelación.
          }

          decision = 'mp-checked';
          remoteStatus = remote?.status ?? 'not-found';
        }

        payment.status = PaymentStatus.CANCELLED;
        payment.statusDetail =
          status === PaymentStatus.IN_PROCESS
            ? 'Payment expired (timeout 2h in_process)'
            : 'Payment expired (timeout 1h)';
        payment.updatedAt = new Date();

        // El timeout de in_process libera el slot: la reserva seguía retenida
        // esperando la acreditación. En pending la expiración la decide
        // reservationExpiryJob con su verificación completa.
        //
        // Antes de expirar se confirma que no exista un cobro APPROVED para la
        // reserva (otro intento ya acreditado). Cualquier reconciliación necesita
        // el lock de la reserva que este job ya tiene, así que la consulta es
        // definitiva hasta el commit.
        let expiredReservation = false;
        if (
          status === PaymentStatus.IN_PROCESS &&
          reservation?.status === RESERVATION_STATUS.PENDING_PAYMENT
        ) {
          const approvedPayment = await txEm.findOne(Payment, {
            reservation: reservation.id,
            status: PaymentStatus.APPROVED,
          });

          if (!approvedPayment) {
            reservation.status = RESERVATION_STATUS.EXPIRED;
            expiredReservation = true;
          }
        }

        await txEm.flush();

        if (expiredReservation && reservation?.userCoupon) {
          await liberarSiVinculado(reservation.id, reservation.userCoupon.id, txEm);
        }

        return {
          action: 'cancelled',
          paymentId: payment.id,
          reservationId,
          preferenceId,
          decision,
          remoteStatus,
          mpError,
          expiredReservation,
        };
      });

      if (outcome.action === 'none') continue;

      if (outcome.action === 'in-process-wait') {
        console.log(
          `[payment-expiry] Payment ${outcome.paymentId} in_process${outcome.remoteStatus ? ` ('${outcome.remoteStatus}' en MercadoPago)` : ''}: sin resolución, se reintenta en el próximo tick (reserva ${outcome.reservationId}).`
        );
        continue;
      }

      if (outcome.action === 'promoted') {
        console.log(
          `[payment-expiry] Payment ${outcome.paymentId} marcado in_process (MercadoPago '${outcome.remoteStatus}', reserva ${outcome.reservationId}): no se cancela, se espera la acreditación.`
        );
        continue;
      }

      if (outcome.action === 'mp-error-wait') {
        console.warn(
          `[payment-expiry] Payment ${outcome.paymentId} in_process sin verificar en MercadoPago (${outcome.mpError}); NO se cancela, se reintenta en el próximo tick (reserva ${outcome.reservationId}).`
        );
        continue;
      }

      if (outcome.action === 'orphan-approved' || outcome.action === 'orphan-rejected') {
        const mpStatus = outcome.action === 'orphan-approved' ? 'aprobado' : 'rechazado';
        const localStatus =
          outcome.action === 'orphan-approved' ? PaymentStatus.CONFLICT : PaymentStatus.CANCELLED;

        console.error(
          `[payment-expiry] Payment ${outcome.paymentId} ${mpStatus} en MercadoPago pero la reserva ${outcome.reservationId} está en estado final '${outcome.reservationStatus}': no se reconcilia y se marca como '${localStatus}'. Requiere revisión manual.`
        );
        continue;
      }

      if (outcome.action === 'approved') {
        // Fuera de la transacción del job: `reconcileAndTransition` abre la suya
        // y lockea reserva → pago, en ese orden.
        try {
          const result = await reconcileAndTransition(
            outcome.reservationId,
            outcome.paymentId,
            'approved',
            outcome.mpPayload
          );

          if (result.success) {
            console.log(
              `[payment-expiry] Payment ${outcome.paymentId} aprobado en MercadoPago: reconciliado y aplicado sobre la reserva ${outcome.reservationId}${
                result.conflict ? ` (conflicto: ${result.conflict})` : ''
              }.`
            );
          } else {
            console.warn(
              `[payment-expiry] Payment ${outcome.paymentId} aprobado en MercadoPago pero no se pudo reconciliar (reserva ${outcome.reservationId}): ${result.conflict}. Requiere revisión manual.`
            );

            // Un fallo persistente (p. ej. reserva en estado final) no debe
            // reintentarse cada 5 min hasta el timeout: se cuenta el intento.
            await recordReconcileFailure(
              outcome.paymentId,
              'approved',
              result.conflict ?? 'UNKNOWN_CONFLICT'
            );
          }
        } catch (error) {
          // Un fallo acá no debe cortar el resto de los candidatos: el pago
          // sigue pending y la próxima ejecución (o el polling) reintenta.
          console.error(
            `[payment-expiry] Error al reconciliar el Payment ${outcome.paymentId} (reserva ${outcome.reservationId}): ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        continue;
      }

      if (outcome.action === 'reconcile-rejected' || outcome.action === 'reconcile-cancelled') {
        const mpStatus = outcome.action === 'reconcile-rejected' ? 'rejected' : 'cancelled';

        // Fuera de la transacción del job: `reconcileAndTransition` abre la suya.
        // `rejected` aplica el rechazo respetando el hold de 10 min de la
        // reserva; `cancelled` solo actualiza el Payment (no transiciona la
        // reserva, la liberación la hace reservationExpiryJob).
        try {
          const result = await reconcileAndTransition(
            outcome.reservationId,
            outcome.paymentId,
            mpStatus,
            outcome.mpPayload
          );

          if (result.success) {
            console.log(
              `[payment-expiry] Payment ${outcome.paymentId} ${mpStatus} en MercadoPago: reconciliado sobre la reserva ${outcome.reservationId}${
                result.conflict ? ` (conflicto: ${result.conflict})` : ''
              }.`
            );
          } else {
            console.warn(
              `[payment-expiry] Payment ${outcome.paymentId} ${mpStatus} en MercadoPago pero no se pudo reconciliar (reserva ${outcome.reservationId}): ${result.conflict}. Requiere revisión manual.`
            );

            // Un fallo persistente no debe reintentarse cada 5 min hasta el
            // timeout de 2h: se cuenta el intento y, tras el límite, el pago
            // se cierra como `cancelled` (MP garantiza que no hubo cobro).
            await recordReconcileFailure(
              outcome.paymentId,
              mpStatus,
              result.conflict ?? 'UNKNOWN_CONFLICT'
            );
          }
        } catch (error) {
          // Un fallo acá no debe cortar el resto de los candidatos: el pago
          // sigue in_process y la próxima ejecución (o el polling) reintenta.
          console.error(
            `[payment-expiry] Error al reconciliar el Payment ${outcome.paymentId} como ${mpStatus} (reserva ${outcome.reservationId}): ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
        continue;
      }

      cancelledCount += 1;

      switch (outcome.decision) {
        case 'direct-old':
          console.log(
            `[payment-expiry] Payment ${outcome.paymentId} cancelado directo: antigüedad > 24h (reserva ${outcome.reservationId}).`
          );
          break;
        case 'mp-checked':
          console.log(
            `[payment-expiry] Payment ${outcome.paymentId} cancelado tras consultar MercadoPago (estado remoto '${outcome.remoteStatus}', reserva ${outcome.reservationId}).`
          );
          break;
        case 'mp-error':
          console.warn(
            `[payment-expiry] Payment ${outcome.paymentId} cancelado por timeout: falló la consulta a MercadoPago (${outcome.mpError}); se aplica fail-safe (reserva ${outcome.reservationId}).`
          );
          break;
        case 'no-preference':
          console.warn(
            `[payment-expiry] Payment ${outcome.paymentId} cancelado sin consultar MercadoPago: no tiene preferenceId (reserva ${outcome.reservationId}).`
          );
          break;
      }

      if (outcome.expiredReservation) {
        console.log(
          `[payment-expiry] Reserva ${outcome.reservationId} expirada por timeout de in_process > 2h: slot liberado.`
        );
      }

      // Best-effort y fuera del lock: un fallo en MP NO revierte la cancelación.
      if (outcome.preferenceId) {
        try {
          await mercadoPagoService.cancelPreference(outcome.preferenceId);
        } catch (error) {
          console.warn(
            `[payment-expiry] No se pudo invalidar la preferencia ${outcome.preferenceId} del Payment ${outcome.paymentId}: ${
              error instanceof Error ? error.message : String(error)
            }`
          );
        }
      }
    }

    if (cancelledCount > 0) {
      console.log(`[payment-expiry] Cancelados ${cancelledCount} pagos por timeout.`);
    }

    return cancelledCount;
  } finally {
    isRunning = false;
  }
}

/**
 * Inicializa el job de expiración de pagos pending/in_process.
 * Se ejecuta cada 5 minutos y una vez al arrancar, para limpiar los pagos
 * abandonados mientras el servidor estuvo caído.
 */
export function initPaymentPendingExpiryJob(): void {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await expirePendingPayments();
    } catch (error) {
      // No se relanza: el cron debe seguir corriendo en la próxima ejecución.
      console.error('[payment-expiry] Error al cancelar pagos por timeout:', error);
    }
  });

  console.log('⏰ [payment-expiry] Programado para ejecutarse cada 5 minutos.');

  void expirePendingPayments().catch((error) => {
    console.error('[payment-expiry] Error en la ejecución inicial:', error);
  });
}
