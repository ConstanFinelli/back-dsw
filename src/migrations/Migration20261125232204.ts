import { Migration } from '@mikro-orm/migrations';

/**
 * Migración de semántica de `Coupon.discount`: fracción (0–1) -> porcentaje (0–100).
 *
 * La columna `discount` pasa de `jsonb` a `numeric(5,2)` con conversión
 * inteligente de los datos existentes:
 * - `0 <= valor <= 1`  -> se asume fracción y se multiplica por 100.
 * - `1 < valor <= 100` -> se asume porcentaje y se deja igual.
 * - Cualquier otro caso (negativos, > 100, null, strings, objetos, arrays,
 *   booleanos) -> fallback a 10%.
 *
 * Se agrega además el constraint de dominio `coupon_discount_range_check`
 * (0–100), cuyo nombre debe coincidir con el `@Check` declarado en la entidad
 * `Coupon` para que `updateSchema()` no lo elimine en dev.
 *
 * IMPORTANTE: no generar esta migración con `migration:create` (no incluye la
 * conversión ×100 y corrompería la semántica de forma silenciosa).
 */
export class Migration20261125232204 extends Migration {

  override async up(): Promise<void> {
    // Conversión inteligente: fracción -> porcentaje, fallback a 10%
    this.addSql(`alter table "coupon"
      alter column "discount" type numeric(5,2)
      using (
        case
          when jsonb_typeof("discount") = 'number'
           and ("discount" #>> '{}')::numeric >= 0
           and ("discount" #>> '{}')::numeric <= 1
            then round((("discount" #>> '{}')::numeric * 100), 2)
          when jsonb_typeof("discount") = 'number'
           and ("discount" #>> '{}')::numeric > 1
           and ("discount" #>> '{}')::numeric <= 100
            then round(("discount" #>> '{}')::numeric, 2)
          else 10
        end
      );`);

    // Constraint de dominio
    this.addSql(`alter table "coupon"
      add constraint "coupon_discount_range_check"
      check ("discount" >= 0 and "discount" <= 100);`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table "coupon" drop constraint if exists "coupon_discount_range_check";`);
    // Revierte el esquema a jsonb/fracción; no reconstruye con exactitud los
    // valores que ya eran porcentaje antes de la migración (aceptable: base de pruebas).
    this.addSql(`alter table "coupon"
      alter column "discount" type jsonb
      using to_jsonb("discount" / 100);`);
  }

}
