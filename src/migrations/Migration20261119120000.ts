import { Migration } from '@mikro-orm/migrations';

/**
 * Nuevo estado de `Payment`: 'conflict'.
 *
 * Se usa para un cobro aprobado por MercadoPago cuyos datos financieros
 * (monto, moneda o external_reference) NO coinciden con el pago esperado: el
 * pago no se aplica a la reserva y queda registrado (con su `raw_payload`
 * completo) para revisión/conciliación manual.
 *
 * En este esquema `payment.status` es `text` con un CHECK constraint generado
 * por MikroORM (nombre por defecto `payment_status_check`, ver
 * Migration20261116211455), así que hay que recrearlo para habilitar el nuevo
 * valor. Se usa `drop ... if exists` para tolerar el caso de que el nombre
 * generado difiera.
 */
export class Migration20261119120000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "payment" drop constraint if exists "payment_status_check";`);
    this.addSql(`alter table "payment" add constraint "payment_status_check" check ("status" in ('pending', 'approved', 'rejected', 'cancelled', 'conflict'));`);
  }

  override async down(): Promise<void> {
    // Falla si quedan filas en 'conflict': deben resolverse (o migrarse a
    // 'rejected') antes de revertir el estado.
    this.addSql(`alter table "payment" drop constraint if exists "payment_status_check";`);
    this.addSql(`alter table "payment" add constraint "payment_status_check" check ("status" in ('pending', 'approved', 'rejected', 'cancelled'));`);
  }

}
