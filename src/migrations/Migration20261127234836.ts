import { Migration } from '@mikro-orm/migrations';

/**
 * Historial de reemplazos del cupón de bienvenida.
 *
 * El cupón de bienvenida es singleton: al crear uno nuevo se desactiva el
 * anterior en lugar de borrarlo, porque puede tener `user_coupon` asociados.
 * `replaced_by_id` / `replaced_at` enlazan el template viejo con el que lo
 * reemplazó y cuándo ocurrió.
 *
 * Idempotente: columnas con `if not exists`, FK guardada por `pg_constraint`
 * y `down` con `if exists`.
 */
export class Migration20261127234836 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table "coupon" add column if not exists "replaced_by_id" int null;`);
    this.addSql(`alter table "coupon" add column if not exists "replaced_at" timestamptz null;`);

    this.addSql(`do $$
      begin
        if not exists (
          select 1
          from pg_constraint
          where conname = 'coupon_replaced_by_id_foreign'
            and conrelid = 'coupon'::regclass
        ) then
          alter table "coupon"
            add constraint "coupon_replaced_by_id_foreign"
            foreign key ("replaced_by_id") references "coupon" ("id")
            on update cascade on delete set null;
        end if;
      end $$;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "coupon" drop constraint if exists "coupon_replaced_by_id_foreign";`);
    this.addSql(`alter table "coupon" drop column if exists "replaced_by_id";`);
    this.addSql(`alter table "coupon" drop column if exists "replaced_at";`);
  }

}
