import { Collection, OneToMany, Rel, Entity, Index, ManyToOne, PrimaryKey, Property } from '@mikro-orm/core';
import { User } from '../user/user.entities.js';
import { Pitch } from '../pitch/pitch.entities.js';
import { Payment } from '../payment/payment.entities.js';
import { UserCoupon } from '../user_coupon/user_coupon.entities.js';

/**
 * Índice único parcial: garantiza a nivel de base de datos que no exista más
 * de una reserva activa para la misma cancha, fecha y hora (fix TOCTOU).
 *
 * El predicado WHERE debe coincidir con RELEASED_STATUSES de
 * reservationStateMachine.ts ('cancelada', 'expirada', 'pago_rechazado').
 * Al ser un índice con `expression`, MikroORM lo compara por nombre al
 * sincronizar el esquema, por lo que no lo elimina en desarrollo.
 */
@Index({
  name: 'idx_unique_reservation_slot',
  expression: `create unique index "idx_unique_reservation_slot" on "reservation" ("pitch_id", "reservation_date", "reservation_time") where "status" not in ('cancelada', 'expirada', 'pago_rechazado')`,
})
@Entity()
export class Reservation {
  @PrimaryKey()
  id!: number;

  @Property({ type: 'date' })
  ReservationDate!: Date;

  @Property()
  ReservationTime!: string;

  @ManyToOne(() => User ) 
  user!: Rel<User>; // interfaz para la inicialización de la base de datos y relaciones, typescript con reflect-metadata produce errores y hace necesario esto

  @ManyToOne(() => Pitch )
  pitch!: Rel<Pitch>;

  /** Valores válidos: ver RESERVATION_STATUS en reservationStateMachine.ts (incluye 'listo_pagar'). */
  @Property()
  status!: string;

  /** Fecha/hora en la que expira el hold de pago (solo aplica a 'pendiente_pago'). */
  @Property({ nullable: true })
  paymentExpiresAt?: Date;

  @Property({ type: 'smallint', nullable: true })
  pitchRating?: number;

  @Property({ nullable: true })
  reminderSentAt?: Date;

  @Property({ type: 'decimal', precision: 10, scale: 2, columnType: 'decimal(10,2)', nullable: true, runtimeType: 'number' })
  totalAmount?: number;

  @Property({ type: 'decimal', precision: 10, scale: 2, columnType: 'decimal(10,2)', nullable: true, runtimeType: 'number' })
  depositAmount?: number;

  @Property({ type: 'decimal', precision: 10, scale: 2, nullable: true, runtimeType: 'number' })
  originalAmount?: number;

  @Property({ type: 'decimal', precision: 5, scale: 2, nullable: true, runtimeType: 'number' })
  discountPercent?: number;

  @Index({ name: 'idx_reservation_user_coupon_id' })
  @ManyToOne(() => UserCoupon, {
    nullable: true,
    deleteRule: 'set null'
  })
  userCoupon?: Rel<UserCoupon> | null;

  @OneToMany(() => Payment, (payment) => payment.reservation)
  payments = new Collection<Payment>(this);

  @Property({ onCreate: () => new Date() })
  createdAt!: Date;

  /** Devuelve true si el hold de pago ya venció. */
  public isExpired(now: Date = new Date()): boolean {
    return !!this.paymentExpiresAt && now.getTime() > new Date(this.paymentExpiresAt).getTime();
  }
}
