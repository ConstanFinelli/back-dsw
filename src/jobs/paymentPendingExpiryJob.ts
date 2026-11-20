import cron from 'node-cron';
import { LockMode } from '@mikro-orm/core';
import orm from '../shared/db/orm.js';
import { Payment, PaymentStatus } from '../payment/payment.entities.js';
import { mercadoPagoService } from '../payment/mercadopago.service.js';
import { reconcileAndTransition } from '../payment/payment.controller.js';

/**
 * Antigüedad a partir de la cual un `Payment` pending se considera abandonado.
 * Un usuario que crea la preferencia en MercadoPago y nunca paga deja el pago
 * en `pending` indefinidamente; como `reservationExpiryJob` no expira reservas
 * con pagos activos, el slot quedaría bloqueado. Este job corta ese caso.
 */
const PENDING_PAYMENT_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Ventana en la que se consulta MercadoPago antes de cancelar.
 *
 * Entre 1h y 24h de antigüedad el pago puede estar acreditado en MP pero no
 * reconciliado todavía por el polling (el usuario pagó y cerró la pestaña).
 * Pasadas 24h se asume que la preferencia ya expiró y se cancela directo, sin
 * gastar una llamada a la API.
 */
const MP_VERIFICATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Motivo por el que se decidió cancelar, usado para loggear cada caso. */
type CancelDecision = 'direct-old' | 'mp-checked' | 'mp-error' | 'no-preference';

/** Resultado interno de la evaluación de un pago dentro de la transacción. */
type ExpiryOutcome =
  | { cancelled: false }
  | {
      cancelled: false;
      skipped: 'approved';
      paymentId: number;
      reservationId: number;
      mpPayload: Record<string, unknown>;
    }
  | {
      cancelled: true;
      paymentId: number;
      reservationId: number;
      preferenceId?: string;
      decision: CancelDecision;
      remoteStatus?: string;
      mpError?: string;
    };

/**
 * Cancela los `Payment` en estado pending con más de 1 hora de antigüedad.
 *
 * Antes de cancelar se valida contra MercadoPago, porque el pago pudo
 * acreditarse sin que el polling llegara a reconciliarlo:
 * - `age > 24h`: se cancela directo (la preferencia ya expiró en MP).
 * - `1h < age <= 24h`: se consulta `getPaymentStatus(preferenceId)`.
 *   - `approved`: NO se cancela; se reconcilia contra la reserva con
 *     `reconcileAndTransition` (fuera de la transacción del job) para que el
 *     pago quede aprobado y la reserva avance aunque el usuario haya cerrado
 *     la pestaña antes del polling.
 *   - cualquier otro estado (o `null`): se cancela normalmente.
 *   - error de consulta (red, credenciales, etc.): se cancela igual (fail-safe).
 *
 * La lectura inicial de candidatos es solo una aproximación sin lock. La
 * decisión se toma dentro de una transacción con `PESSIMISTIC_WRITE` sobre el
 * `Payment`, para serializar contra el polling (`GET /api/payments/check/:id`)
 * y contra la reconciliación, que pueden cambiar el estado entre la query y
 * el lock. Si el polling gana el lock, el pago deja de estar pending y el job
 * no lo toca; si el job gana, el polling verá `cancelled` al retomar.
 *
 * La consulta a MercadoPago se hace con el lock tomado: así el estado remoto
 * leído corresponde al pago que efectivamente se va a cancelar.
 *
 * La invalidación de la preferencia en MercadoPago se hace fuera del lock y
 * después del commit, best-effort: si falla, el pago igual queda cancelado en
 * la DB (el polling posterior no podrá acreditarlo porque ya no está pending).
 *
 * Al quedar el pago cancelado, `reservationExpiryJob` deja de verlo como pago
 * activo y expira la reserva en su próxima ejecución, liberando el slot.
 *
 * @returns cantidad de pagos efectivamente cancelados
 */
export async function expirePendingPayments(now: Date = new Date()): Promise<number> {
  const em = orm.em.fork();
  const cutoff = new Date(now.getTime() - PENDING_PAYMENT_TIMEOUT_MS);

  const candidates = await em.find(Payment, {
    status: PaymentStatus.PENDING,
    createdAt: { $lte: cutoff },
  });

  let cancelledCount = 0;

  for (const candidate of candidates) {
    // Una transacción por pago: lock del menor tiempo posible y sin bloquear
    // el cobro de otras reservas.
    const outcome = await em.transactional(async (txEm): Promise<ExpiryOutcome> => {
      const locked = await txEm.findOne(
        Payment,
        { id: candidate.id },
        { lockMode: LockMode.PESSIMISTIC_WRITE }
      );

      if (!locked) return { cancelled: false };

      // El polling pudo aprobar/rechazar el pago mientras se esperaba el lock.
      if (locked.status !== PaymentStatus.PENDING) return { cancelled: false };

      // La antigüedad no cambia, pero se revalida por prolijidad del contrato.
      if (new Date(locked.createdAt).getTime() > cutoff.getTime()) {
        return { cancelled: false };
      }

      const reservationId = locked.reservation.id;
      const preferenceId = locked.preferenceId;
      const ageMs = now.getTime() - new Date(locked.createdAt).getTime();

      let decision: CancelDecision;
      let remoteStatus: string | undefined;
      let mpError: string | undefined;

      if (ageMs > MP_VERIFICATION_WINDOW_MS) {
        // Preferencia vieja: ya expiró en MP, no hace falta consultar.
        decision = 'direct-old';
      } else if (!preferenceId) {
        // Sin preferencia no hay nada que consultar; se cancela igual.
        decision = 'no-preference';
      } else {
        try {
          const remote = await mercadoPagoService.getPaymentStatus(preferenceId, {
            amount: Number(locked.amount),
            type: locked.type,
          });

          if (remote?.status === 'approved') {
            return {
              cancelled: false,
              skipped: 'approved',
              paymentId: locked.id,
              reservationId,
              mpPayload: remote.raw,
            };
          }

          decision = 'mp-checked';
          remoteStatus = remote?.status ?? 'not-found';
        } catch (error) {
          // Fail-safe: si MP no responde, se mantiene el comportamiento previo.
          decision = 'mp-error';
          mpError = error instanceof Error ? error.message : String(error);
        }
      }

      locked.status = PaymentStatus.CANCELLED;
      locked.statusDetail = 'Payment expired (timeout 1h)';
      await txEm.flush();

      return {
        cancelled: true,
        paymentId: locked.id,
        reservationId,
        preferenceId,
        decision,
        remoteStatus,
        mpError,
      };
    });

    if (!outcome.cancelled) {
      if ('skipped' in outcome && outcome.skipped === 'approved') {
        // Fuera de la transacción del job: `reconcileAndTransition` abre la
        // suya y lockea reserva → pago, en ese orden. Llamarla con el lock
        // tomado invertiría el orden y podría producir un deadlock.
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
    console.log(`[payment-expiry] Cancelados ${cancelledCount} pagos pending por timeout.`);
  }

  return cancelledCount;
}

/**
 * Inicializa el job de expiración de pagos pending.
 * Se ejecuta cada 5 minutos y una vez al arrancar, para limpiar los pagos
 * abandonados mientras el servidor estuvo caído.
 */
export function initPaymentPendingExpiryJob(): void {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await expirePendingPayments();
    } catch (error) {
      // No se relanza: el cron debe seguir corriendo en la próxima ejecución.
      console.error('[payment-expiry] Error al cancelar pagos pending por timeout:', error);
    }
  });

  console.log('⏰ [payment-expiry] Programado para ejecutarse cada 5 minutos.');

  void expirePendingPayments().catch((error) => {
    console.error('[payment-expiry] Error en la ejecución inicial:', error);
  });
}
