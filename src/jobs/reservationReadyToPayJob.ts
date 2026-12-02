import cron from 'node-cron';
import { raw } from '@mikro-orm/core';
import orm from '../shared/db/orm.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { RESERVATION_STATUS } from '../reservation/reservationStateMachine.js';

/** Horas de anticipación por defecto para habilitar el pago del resto. */
const DEFAULT_READY_TO_PAY_HOURS = 1;

/**
 * Lee `RESERVATION_READY_TO_PAY_HOURS` del entorno.
 * Si no está definida o no es un número positivo, usa el default (1 hora).
 * Se lee en cada ejecución para no depender del orden de carga de dotenv.
 */
export function getReadyToPayHours(): number {
  const parsed = Number.parseFloat(process.env.RESERVATION_READY_TO_PAY_HOURS ?? '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_READY_TO_PAY_HOURS;
}

/**
 * Marca como 'listo_pagar' todas las reservas en 'confirmada' cuyo turno
 * comienza dentro de las próximas `RESERVATION_READY_TO_PAY_HOURS` horas.
 *
 * Usa nativeUpdate para que la transición sea atómica: el UPDATE aplica el
 * filtro de estado y la ventana temporal en la misma sentencia, sin ventana
 * TOCTOU. La ventana se arma con SQL crudo parametrizado (el intervalo se
 * pasa como parámetro, nunca se interpola texto).
 *
 * Solo afecta a 'confirmada': los holds en 'pendiente_pago' (que expiran por
 * su propio job) y las reservas ya en 'listo_pagar' / 'en curso' no se tocan.
 *
 * @returns cantidad de reservas transicionadas
 */
export async function markReservationsReadyToPay(): Promise<number> {
  const hours = getReadyToPayHours();
  const em = orm.em.fork();

  // "YYYY-MM-DD HH:MM:SS" (date + time) son componentes de hora de pared de
  // Argentina: se interpretan explícitamente en esa zona (AT TIME ZONE) para
  // obtener el instante UTC y compararlo con now() (timestamptz). NO depender
  // del timezone de sesión, que el pool fija a UTC.
  const readyWindow = raw(
    `(reservation_date || ' ' || reservation_time)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires' BETWEEN now() AND now() + (? * interval '1 hour')`,
    [hours]
  );

  const affected = await em.nativeUpdate(
    Reservation,
    {
      status: RESERVATION_STATUS.CONFIRMED,
      [readyWindow]: [],
    },
    { status: RESERVATION_STATUS.READY_TO_PAY }
  );

  console.log(
    `[ReservationReadyToPayJob] Ejecutado: ${affected} reserva(s) pasaron a '${RESERVATION_STATUS.READY_TO_PAY}' (ventana: ${hours} h).`
  );

  return affected;
}

/**
 * Inicializa el job de ready-to-pay.
 * Se ejecuta cada 5 minutos y una vez al arrancar, para cubrir la ventana
 * mientras el servidor estuvo caído.
 */
export function initReservationReadyToPayJob(): void {
  cron.schedule('*/5 * * * *', async () => {
    try {
      await markReservationsReadyToPay();
    } catch (error) {
      // No se relanza: el cron debe seguir corriendo en la próxima ejecución.
      console.error('[ReservationReadyToPayJob] Error al actualizar reservas listas para pagar:', error);
    }
  });

  console.log('⏰ [ReservationReadyToPayJob] Programado para ejecutarse cada 5 minutos.');

  void markReservationsReadyToPay().catch((error) => {
    console.error('[ReservationReadyToPayJob] Error en la ejecución inicial:', error);
  });
}
