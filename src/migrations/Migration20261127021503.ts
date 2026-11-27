import { Migration } from '@mikro-orm/migrations';

export class Migration20261127021503 extends Migration {

  override async up(): Promise<void> {
    // 1. Agregar columna used_at a user_coupon
    this.addSql(`alter table "user_coupon" add column "used_at" timestamptz;`);

    // 2. Agregar columnas a reservation
    this.addSql(`alter table "reservation" add column "original_amount" numeric(10,2);`);
    this.addSql(`alter table "reservation" add column "discount_percent" numeric(5,2);`);
    this.addSql(`alter table "reservation" add column "user_coupon_id" integer;`);

    // 3. FK con ON DELETE SET NULL
    this.addSql(`alter table "reservation" add constraint "reservation_user_coupon_id_foreign" foreign key ("user_coupon_id") references "user_coupon" ("id") on update cascade on delete set null;`);

    // 4. Índice para consultas de liberación
    this.addSql(`create index "idx_reservation_user_coupon_id" on "reservation" ("user_coupon_id");`);

    // 5. Columnas de cupón
    this.addSql(`alter table "coupon" add column "is_welcome" boolean not null default false;`);
    this.addSql(`alter table "coupon" add column "is_template" boolean not null default false;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "idx_reservation_user_coupon_id";`);
    this.addSql(`alter table "reservation" drop constraint if exists "reservation_user_coupon_id_foreign";`);
    this.addSql(`alter table "reservation" drop column if exists "user_coupon_id";`);
    this.addSql(`alter table "reservation" drop column if exists "discount_percent";`);
    this.addSql(`alter table "reservation" drop column if exists "original_amount";`);
    this.addSql(`alter table "user_coupon" drop column if exists "used_at";`);
    this.addSql(`alter table "coupon" drop column if exists "is_template";`);
    this.addSql(`alter table "coupon" drop column if exists "is_welcome";`);
  }

}
