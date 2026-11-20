import { Migration } from '@mikro-orm/migrations';

/**
 * Flujo de reserva con hold temporal:
 *  1. Nuevo estado inicial 'pendiente_pago' y renombre 'pendiente' -> 'confirmada'.
 *  2. Columna payment_expires_at (hold de 10 minutos).
 *  3. Índice único parcial que resuelve el TOCTOU a nivel de base de datos.
 *
 * Estados liberadores del slot: cancelada, expirada, pago_rechazado.
 * El predicado del índice debe coincidir con RELEASED_STATUSES en
 * src/reservation/reservationStateMachine.ts.
 */
export class Migration20261114230000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "reservation" add column "payment_expires_at" timestamptz null;`);

    // Renombre del estado confirmado (antes 'pendiente')
    this.addSql(`update "reservation" set "status" = 'confirmada' where "status" = 'pendiente';`);

    // Garantía de no-doble-reserva ante concurrencia
    this.addSql(`create unique index "idx_unique_reservation_slot" on "reservation" ("pitch_id", "reservation_date", "reservation_time") where "status" not in ('cancelada', 'expirada', 'pago_rechazado');`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index "idx_unique_reservation_slot";`);
    this.addSql(`update "reservation" set "status" = 'pendiente' where "status" = 'confirmada';`);
    this.addSql(`alter table "reservation" drop column "payment_expires_at";`);
  }

}
