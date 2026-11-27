/**
 * Máquina de estados de cupones de usuario (UserCoupon).
 *
 * Define los estados válidos y las transiciones permitidas.
 * Patrón consistente con reservationStateMachine.ts.
 */

export const USER_COUPON_STATUS = {
  ACTIVE: 'active',
  USED: 'used',
  EXPIRED: 'expired'
} as const;

export type UserCouponStatus = (typeof USER_COUPON_STATUS)[keyof typeof USER_COUPON_STATUS];

/** Estados válidos para `status` (usar en validaciones de esquema). */
export const USER_COUPON_STATUS_VALUES: UserCouponStatus[] = Object.values(USER_COUPON_STATUS);

/**
 * Transiciones permitidas.
 * 
 * `active → used`: cuando el cupón se aplica a una reserva
 * `active → expired`: cuando el cupón vence (job de expiración)
 * `used → active`: cuando se libera el cupón (cancelación de reserva)
 * `expired → active`: cuando el admin reactiva manualmente un cupón expirado
 */
export const VALID_TRANSITIONS: Record<string, readonly string[]> = {
  [USER_COUPON_STATUS.ACTIVE]: [
    USER_COUPON_STATUS.USED,
    USER_COUPON_STATUS.EXPIRED
  ],
  [USER_COUPON_STATUS.USED]: [
    USER_COUPON_STATUS.ACTIVE
  ],
  [USER_COUPON_STATUS.EXPIRED]: [
    USER_COUPON_STATUS.ACTIVE
  ]
};

/**
 * Valida si una transición de estado es permitida.
 */
export function isValidTransition(from: string, to: string): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Estados que indican que el cupón está disponible para usar.
 */
export const AVAILABLE_STATUSES: UserCouponStatus[] = [
  USER_COUPON_STATUS.ACTIVE
];

/**
 * Estados que indican que el cupón no está disponible (ya usado o expirado).
 */
export const UNAVAILABLE_STATUSES: UserCouponStatus[] = [
  USER_COUPON_STATUS.USED,
  USER_COUPON_STATUS.EXPIRED
];
