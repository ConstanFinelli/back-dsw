import cron from 'node-cron';
import { LockMode } from '@mikro-orm/core';
import orm from '../shared/db/orm.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { Payment, PaymentStatus } from '../payment/payment.entities.js';
import { RESERVATION_STATUS } from '../reservation/reservationStateMachine.js';
import { liberarSiVinculado } from '../reservation/reservation.controller.js';

/**
 * Estados de `Payment` que indican un cobro en curso o ya acreditado. Mientras
 * exista uno de estos, la reserva NO se expira: el polling (o la primitiva de
 * reconciliación) es quien decide el destino de la reserva.
 */
const ACTIVE_PAYMENT_STATUSES: PaymentStatus[] = [PaymentStatus.PENDING, PaymentStatus.APPROVED];

/**
 * Marca como 'expirada' las reservas en 'pendiente_pago' cuyo hold venció y que
 * no tienen ningún pago activo (pending/approved).
 *
 * La lectura inicial de candidatas es solo una aproximación sin lock. La
 * decisión se toma dentro de una transacción con `PESSIMISTIC_WRITE` sobre la
 * reserva, respetando el mismo orden de lock que `reconcileAndTransition`
 * (Reservation primero): si el pago gana el lock, el job reevalúa el estado y
 * no toca la fila; si el job gana el lock, ve el `Payment` pendiente y tampoco
 * expira.
 *
 * @returns cantidad de reservas efectivamente expiradas
 */
export async function expirePendingReservations(now: Date = new Date()): Promise<number> {
  const em = orm.em.fork();

  const candidates = await em.find(Reservation, {
    status: RESERVATION_STATUS.PENDING_PAYMENT,
    paymentExpiresAt: { $lte: now },
  });

  let expiredCount = 0;

  for (const candidate of candidates) {
    // Una transacción por reserva: mantiene el lock el menor tiempo posible y
    // no bloquea el flujo de pago de otras reservas.
    const outcome = await em.transactional(async (txEm) => {
      const locked = await txEm.findOne(
        Reservation,
        { id: candidate.id },
        {
          populate: ['userCoupon'],
          lockMode: LockMode.PESSIMISTIC_WRITE,
        }
      );

      if (!locked) return false;

      // Reconciliación o expiración previa: ya no es 'pendiente_pago'.
      if (locked.status !== RESERVATION_STATUS.PENDING_PAYMENT) return false;

      // El hold pudo haber cambiado mientras se esperaba el lock.
      if (!locked.paymentExpiresAt || new Date(locked.paymentExpiresAt).getTime() > now.getTime()) {
        return false;
      }

      const activePayment = await txEm.findOne(Payment, {
        reservation: locked.id,
        status: { $in: ACTIVE_PAYMENT_STATUSES },
      });

      if (activePayment) {
        // NO expirar: hay un cobro en curso o ya aprobado. Si está approved, la
        // primitiva de reconciliación aplicará la transición (o ya lo hizo); si
        // está pending, el polling lo resolverá.
        console.log(
          `[ReservationExpiryJob] Reserva ${locked.id} NO expirada: tiene Payment ${activePayment.id} en estado '${activePayment.status}'.`
        );
        return false;
      }

      locked.status = RESERVATION_STATUS.EXPIRED;
      await txEm.flush();

      // La reserva ya está expirada (no cuenta como activa en la verificación).
      if (locked.userCoupon) {
        await liberarSiVinculado(locked.id, locked.userCoupon?.id, txEm);
      }

      console.log(`[ReservationExpiryJob] Reserva ${locked.id} expirada (sin pagos activos).`);
      return true;
    });

    if (outcome) expiredCount += 1;
  }

  if (expiredCount > 0) {
    console.log(`[ReservationExpiryJob] Expiradas ${expiredCount} reservas pendientes de pago.`);
  }

  return expiredCount;
}

/**
 * Inicializa el job de expiración de holds.
 * Se ejecuta cada 2 minutos y una vez al arrancar para limpiar holds vencidos
 * mientras el servidor estuvo caído.
 */
export function initReservationExpiryJob(): void {
  cron.schedule('*/2 * * * *', async () => {
    try {
      await expirePendingReservations();
    } catch (error) {
      console.error('[ReservationExpiryJob] Error al expirar reservas:', error);
    }
  });

  console.log('⏰ [ReservationExpiryJob] Programado para ejecutarse cada 2 minutos.');

  void expirePendingReservations().catch((error) => {
    console.error('[ReservationExpiryJob] Error en la ejecución inicial:', error);
  });
}
