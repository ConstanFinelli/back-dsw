/**
 * Máquina de estados de reservas.
 *
 * Un único lugar define los estados válidos, qué estados liberan el slot
 * (no bloquean disponibilidad) y qué transiciones están permitidas.
 * El invariante de no-doble-reserva se garantiza a nivel de base de datos
 * con el índice único parcial `idx_unique_reservation_slot`, que usa
 * exactamente el mismo conjunto RELEASED_STATUSES.
 */

export const RESERVATION_STATUS = {
  PENDING_PAYMENT: 'pendiente_pago',
  CONFIRMED: 'confirmada',
  READY_TO_PAY: 'listo_pagar',
  IN_PROGRESS: 'en curso',
  COMPLETED: 'completada',
  CANCELLED: 'cancelada',
  ABSENT: 'ausente',
  EXPIRED: 'expirada',
  PAYMENT_REJECTED: 'pago_rechazado',
} as const;

export type ReservationStatus = (typeof RESERVATION_STATUS)[keyof typeof RESERVATION_STATUS];

/** Estados válidos para `status` (usar en validaciones de esquema). */
export const STATUS_VALUES: ReservationStatus[] = Object.values(RESERVATION_STATUS);

/**
 * Estados que NO bloquean el slot: modificarlos exige mantener sincronizado
 * el predicado WHERE del índice único parcial de la migración.
 * IMPORTANTE: si se agrega un estado liberador, actualizar la migración/entidad.
 */
export const RELEASED_STATUSES: ReservationStatus[] = [
  RESERVATION_STATUS.CANCELLED,
  RESERVATION_STATUS.EXPIRED,
  RESERVATION_STATUS.PAYMENT_REJECTED,
];

/** Estados terminales: no admiten más transiciones. */
export const FINAL_STATUSES: ReservationStatus[] = [
  RESERVATION_STATUS.COMPLETED,
  RESERVATION_STATUS.CANCELLED,
  RESERVATION_STATUS.ABSENT,
  RESERVATION_STATUS.EXPIRED,
  RESERVATION_STATUS.PAYMENT_REJECTED,
];

/**
 * Transiciones permitidas.
 * `ausente` es terminal y se alcanza desde `confirmada`, `listo_pagar` o
 * `en curso`: el cliente pagó (al menos la seña) pero no se presentó al turno.
 * La transición desde `en curso` la ejecutan OWNER/ADMIN cuando el turno ya
 * comenzó y el cliente no se presentó.
 *
 * `confirmada` -> `listo_pagar` es automática (a menos de 1 hora del turno y
 * con el resto sin pagar); no se dispara desde un endpoint. Los estados de pago
 * (`pendiente_pago` -> `confirmada` y `listo_pagar` -> `en curso`) los define el
 * polling de MercadoPago (`/payments/check`). `listo_pagar` es intermedio: no libera el slot y no
 * es terminal.
 */
export const VALID_TRANSITIONS: Record<string, readonly string[]> = {
  [RESERVATION_STATUS.PENDING_PAYMENT]: [
    RESERVATION_STATUS.CONFIRMED,
    RESERVATION_STATUS.EXPIRED,
    RESERVATION_STATUS.PAYMENT_REJECTED,
    RESERVATION_STATUS.CANCELLED,
  ],
  [RESERVATION_STATUS.CONFIRMED]: [
    RESERVATION_STATUS.READY_TO_PAY,
    RESERVATION_STATUS.IN_PROGRESS,
    RESERVATION_STATUS.CANCELLED,
    RESERVATION_STATUS.ABSENT,
  ],
  [RESERVATION_STATUS.READY_TO_PAY]: [
    RESERVATION_STATUS.IN_PROGRESS,
    RESERVATION_STATUS.CANCELLED,
    RESERVATION_STATUS.ABSENT,
  ],
  [RESERVATION_STATUS.IN_PROGRESS]: [
    RESERVATION_STATUS.COMPLETED,
    RESERVATION_STATUS.ABSENT,
  ],
  [RESERVATION_STATUS.COMPLETED]: [],
  [RESERVATION_STATUS.CANCELLED]: [],
  [RESERVATION_STATUS.ABSENT]: [],
  [RESERVATION_STATUS.EXPIRED]: [],
  [RESERVATION_STATUS.PAYMENT_REJECTED]: [],
};

export function isValidTransition(from: string, to: string): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isFinalStatus(status: string): boolean {
  return FINAL_STATUSES.includes(status as ReservationStatus);
}

/** Minutos que dura el hold de pago antes de expirar automáticamente. */
export const PAYMENT_HOLD_MINUTES = 10;

/** Suma minutos a una fecha sin dependencias externas. */
export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60 * 1000);
}
