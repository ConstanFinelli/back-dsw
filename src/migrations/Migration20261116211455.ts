import { Migration } from '@mikro-orm/migrations';

export class Migration20261116211455 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table "payment" ("id" serial primary key, "reservation_id" int not null, "type" text check ("type" in ('deposit', 'balance')) not null, "amount" decimal(10,2) not null, "currency" varchar(3) not null default 'ARS', "status" text check ("status" in ('pending', 'approved', 'rejected', 'cancelled')) not null default 'pending', "preference_id" varchar(255) null, "payment_id" varchar(255) null, "status_detail" varchar(255) null, "paid_at" timestamptz null, "raw_payload" jsonb null, "created_at" timestamptz not null, "updated_at" timestamptz null);`);
    this.addSql(`alter table "payment" add constraint "payment_payment_id_unique" unique ("payment_id");`);
    this.addSql(`create unique index "idx_unique_approved_payment_type" on "payment" ("reservation_id", "type") where "status" = 'approved';`);

    this.addSql(`alter table "payment" add constraint "payment_reservation_id_foreign" foreign key ("reservation_id") references "reservation" ("id") on update cascade on delete restrict;`);

    this.addSql(`alter table "reservation" add column "total_amount" decimal(10,2) null, add column "deposit_amount" decimal(10,2) null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "payment" cascade;`);

    this.addSql(`alter table "reservation" drop column "total_amount", drop column "deposit_amount";`);
  }

}
