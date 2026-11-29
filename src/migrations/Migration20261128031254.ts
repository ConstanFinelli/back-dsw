import { Migration } from '@mikro-orm/migrations';

/**
 * CHECK constraint para validar que discountAtAssignment esté en rango 0-100.
 * 
 * Esto resuelve la observación #1 de la auditoría de Fase 0: el campo
 * discountAtAssignment no tenía validación a nivel de base de datos.
 * 
 * Idempotente: usa IF NOT EXISTS para el constraint.
 */
export class Migration20261128031254 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint 
          WHERE conname = 'user_coupon_discount_at_assignment_check'
        ) THEN
          ALTER TABLE "user_coupon" 
          ADD CONSTRAINT "user_coupon_discount_at_assignment_check" 
          CHECK (discount_at_assignment >= 0 AND discount_at_assignment <= 100);
        END IF;
      END $$;
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      ALTER TABLE "user_coupon" 
      DROP CONSTRAINT IF EXISTS "user_coupon_discount_at_assignment_check";
    `);
  }

}
