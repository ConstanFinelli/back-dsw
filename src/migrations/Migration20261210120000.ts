import { Migration } from '@mikro-orm/migrations';

/**
 * Intentos fallidos de reconciliación por `Payment`.
 *
 * `paymentPendingExpiryJob` incrementa `reconcile_attempts` cuando
 * `reconcileAndTransition` devuelve `success: false` (p. ej. la reserva ya está
 * en un estado final). Al llegar a 3 el pago se cierra (`conflict` si MP cobró,
 * `cancelled` si MP rechazó/canceló) para no reintentar cada 5 minutos hasta el
 * timeout de 2h.
 *
 * Idempotente: columna con `if not exists` y `down` con `if exists`.
 */
export class Migration20261210120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "payment" add column if not exists "reconcile_attempts" int not null default 0;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "payment" drop column if exists "reconcile_attempts";`);
  }

}
