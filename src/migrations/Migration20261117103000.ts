import { Migration } from '@mikro-orm/migrations';

/**
 * Estado intermedio 'listo_pagar' (reserva a menos de 1 hora del turno con el
 * resto sin pagar): confirmada -> listo_pagar -> en curso.
 *
 * IMPORTANTE: en este esquema `reservation.status` es `varchar(255)` SIN enum
 * nativo ni CHECK constraint (ver Migration20261105203554 y la entidad
 * Reservation, donde `status` es `string`). Por eso no existe el tipo
 * `reservation_status` y no hay DDL de tipo que modificar: la columna ya
 * acepta 'listo_pagar' en Postgres.
 *
 * Esta migración se conserva como registro versionado del nuevo estado para
 * mantener paridad con STATUS_VALUES / RESERVATION_STATUS de
 * src/reservation/reservationStateMachine.ts, y para que el estado quede
 * documentado en el historial de migraciones. Es intencionalmente idempotente
 * y no modifica datos ni el índice único parcial (listo_pagar NO libera slot).
 */
export class Migration20261117103000 extends Migration {

  override async up(): Promise<void> {
    // No-op: la columna status no está restringida a un enum a nivel de base
    // de datos. No se agregar CHECK constraint para no alterar el
    // comportamiento existente ni romper filas legadas ('pendiente').
  }

  override async down(): Promise<void> {
    // No-op por el mismo motivo: no se agregó DDL en up().
  }

}
