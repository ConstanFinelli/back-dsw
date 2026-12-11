import { Migration } from '@mikro-orm/migrations';

/**
 * Nuevo estado de `Payment`: 'in_process'.
 *
 * MercadoPago puede informar `in_process` para un cobro iniciado que todavía no
 * fue resuelto. Se persiste localmente para que:
 *  - `reservationExpiryJob` no libere el slot mientras el cobro pueda acreditarse;
 *  - `paymentPendingExpiryJob` aplique el timeout de 2 horas.
 *
 * En este esquema `payment.status` es `text` con un CHECK constraint generado
 * por MikroORM (nombre por defecto `payment_status_check`, ver
 * Migration20261116211455 / Migration20261119120000), así que hay que recrearlo
 * para habilitar el nuevo valor. Se usa `drop ... if exists` para tolerar el
 * caso de que el nombre generado difiera.
 */
export class Migration20261209120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "payment" drop constraint if exists "payment_status_check";`);
    this.addSql(`alter table "payment" add constraint "payment_status_check" check ("status" in ('pending', 'in_process', 'approved', 'rejected', 'cancelled', 'conflict'));`);
  }

  override async down(): Promise<void> {
    // Falla si quedan filas en 'in_process': deben resolverse (o migrarse a
    // 'pending'/'cancelled') antes de revertir el estado.
    this.addSql(`alter table "payment" drop constraint if exists "payment_status_check";`);
    this.addSql(`alter table "payment" add constraint "payment_status_check" check ("status" in ('pending', 'approved', 'rejected', 'cancelled', 'conflict'));`);
  }

}
