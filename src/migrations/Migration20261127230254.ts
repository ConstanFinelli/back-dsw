import { Migration } from '@mikro-orm/migrations';

/**
 * Garantiza un email único por usuario a nivel de base de datos.
 *
 * Hasta ahora la unicidad dependía exclusivamente del chequeo
 * `UserRepository.findByEmail()` en la aplicación, lo que permitía duplicados
 * ante requests concurrentes (TOCTOU). El constraint `user_email_unique`
 * cierra esa ventana: la segunda escritura falla con SQLSTATE 23505.
 *
 * Es idempotente porque la constraint pudo haberse creado previamente vía
 * `schema:update` en algún entorno (incluida la BD actual de Neon).
 */
export class Migration20261127230254 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`do $$
      begin
        if not exists (
          select 1
          from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          where c.relname = 'user_email_unique'
            and n.nspname = current_schema()
        ) then
          alter table "user" add constraint "user_email_unique" unique ("email");
        end if;
      end $$;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "user" drop constraint if exists "user_email_unique";`);
  }

}
