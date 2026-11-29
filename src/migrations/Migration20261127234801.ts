import { Migration } from '@mikro-orm/migrations';

/**
 * Congela el descuento del cupón al momento de asignarlo a un usuario.
 *
 * `user_coupon.discount_at_assignment` preserva el porcentaje vigente del
 * `coupon` en el instante de la asignación: si luego se edita el template de
 * bienvenida, los cupones ya entregados mantienen su descuento original.
 *
 * Idempotente:
 * - La columna se agrega nullable con `if not exists` (agregarla NOT NULL de
 *   una sola vez fallaría en tablas con filas existentes).
 * - El backfill solo toca filas con `discount_at_assignment` nulo.
 * - `set not null` es seguro de repetir, y se ejecuta después del backfill.
 */
export class Migration20261127234801 extends Migration {

  override async up(): Promise<void> {
    // 1. Columna nullable (idempotente)
    this.addSql(`alter table "user_coupon" add column if not exists "discount_at_assignment" numeric(5,2);`);

    // 2. Backfill: cada cupón asignado hereda el descuento actual de su coupon
    this.addSql(`update "user_coupon" as uc
      set "discount_at_assignment" = c."discount"
      from "coupon" as c
      where c."id" = uc."coupon_id"
        and uc."discount_at_assignment" is null;`);

    // 3. Cualquier fila huérfana (sin coupon asociado) cae a 0 para poder
    //    aplicar NOT NULL sin romper datos.
    this.addSql(`update "user_coupon"
      set "discount_at_assignment" = 0
      where "discount_at_assignment" is null;`);

    // 4. NOT NULL (seguro de repetir)
    this.addSql(`alter table "user_coupon" alter column "discount_at_assignment" set not null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "user_coupon" drop column if exists "discount_at_assignment";`);
  }

}
