import { Entity, Enum, Index, ManyToOne, PrimaryKey, Property, Rel } from '@mikro-orm/core';
import { Reservation } from '../reservation/reservation.entities.js';

export enum PaymentType {
  DEPOSIT = 'deposit',
  BALANCE = 'balance',
}

export enum PaymentStatus {
  PENDING = 'pending',
  /**
   * Pago en proceso de acreditación (revisión de fraude, validación manual).
   * El job `paymentPendingExpiryJob` lo re-checkea cada 5 min desde los 15 min.
   * Si MP lo aprueba antes de 2h, se reconcilia automáticamente.
   * Si MP lo rechaza antes de 2h, se aplica `reconcileAndTransition` (respeta
   * el hold de 10 min de la reserva).
   * Si después de 2h MP sigue sin confirmarlo, se libera la reserva.
   */
  IN_PROCESS = 'in_process',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  CANCELLED = 'cancelled',
  /**
   * Cobro aprobado por MercadoPago cuyos datos financieros (monto, moneda o
   * external_reference) no coinciden con el `Payment` local. La reserva NO se
   * transiciona: el pago queda para revisión/conciliación manual.
   */
  CONFLICT = 'conflict',
}

/**
 * Índice único parcial: como máximo un pago aprobado por (reserva, tipo).
 * Se compara por nombre al sincronizar esquema (no se elimina en dev).
 */
@Index({
  name: 'idx_unique_approved_payment_type',
  expression: `create unique index "idx_unique_approved_payment_type" on "payment" ("reservation_id", "type") where "status" = 'approved'`,
})
@Entity()
export class Payment {
  @PrimaryKey()
  id!: number;

  @ManyToOne(() => Reservation, { deleteRule: 'restrict' })
  reservation!: Rel<Reservation>;

  @Enum(() => PaymentType)
  type!: PaymentType;

  @Property({ type: 'decimal', precision: 10, scale: 2, columnType: 'decimal(10,2)' })
  amount!: number;

  @Property({ length: 3, default: 'ARS' })
  currency: string = 'ARS';

  @Enum({ items: () => PaymentStatus, default: PaymentStatus.PENDING })
  status: PaymentStatus = PaymentStatus.PENDING;

  @Property({ length: 255, nullable: true })
  preferenceId?: string;

  @Property({ length: 255, nullable: true, unique: true })
  paymentId?: string;

  @Property({ length: 255, nullable: true })
  statusDetail?: string;

  @Property({ nullable: true })
  paidAt?: Date;

  @Property({ type: 'json', nullable: true })
  rawPayload?: Record<string, unknown>;

  /**
   * Intentos fallidos de reconciliación de este pago.
   *
   * Lo incrementa `paymentPendingExpiryJob` cuando `reconcileAndTransition`
   * devuelve `success: false` (p. ej. la reserva ya está en un estado final).
   * Al llegar a 3 intentos el pago se cierra (`conflict` si MP cobró,
   * `cancelled` si MP rechazó/canceló) para dejar de reintentar cada 5 min.
   */
  @Property({ default: 0 })
  reconcileAttempts?: number;

  @Property({ onCreate: () => new Date() })
  createdAt!: Date;

  @Property({ onUpdate: () => new Date(), nullable: true })
  updatedAt?: Date;
}
