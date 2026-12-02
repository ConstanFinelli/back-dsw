import { describe, expect, it } from 'vitest';
import {
  AVAILABLE_STATUSES,
  UNAVAILABLE_STATUSES,
  USER_COUPON_STATUS as C,
  USER_COUPON_STATUS_VALUES,
  VALID_TRANSITIONS,
  isValidTransition,
} from './couponStateMachine.js';

/**
 * Test 2 — Máquina de estados de cupones de usuario (UserCoupon).
 *
 * Ciclo: active → used | expired, con liberación (used → active) y
 * reactivación manual por admin (expired → active).
 */

describe('couponStateMachine — transiciones válidas', () => {
  it('permite usar o expirar un cupón activo', () => {
    expect(isValidTransition(C.ACTIVE, C.USED)).toBe(true);
    expect(isValidTransition(C.ACTIVE, C.EXPIRED)).toBe(true);
  });

  it('permite liberar (used → active) y reactivar (expired → active)', () => {
    expect(isValidTransition(C.USED, C.ACTIVE)).toBe(true);
    expect(isValidTransition(C.EXPIRED, C.ACTIVE)).toBe(true);
  });
});

describe('couponStateMachine — transiciones inválidas', () => {
  it('no permite estados identidad', () => {
    for (const status of USER_COUPON_STATUS_VALUES) {
      expect(isValidTransition(status, status), `${status} → ${status}`).toBe(false);
    }
  });

  it('no permite pasar de used a expired ni de expired a used', () => {
    expect(isValidTransition(C.USED, C.EXPIRED)).toBe(false);
    expect(isValidTransition(C.EXPIRED, C.USED)).toBe(false);
  });

  it('rechaza estados desconocidos', () => {
    expect(isValidTransition('no_existe', C.ACTIVE)).toBe(false);
    expect(isValidTransition(C.ACTIVE, 'no_existe')).toBe(false);
  });

  it('no declara destinos inexistentes ni duplicados', () => {
    for (const [from, targets] of Object.entries(VALID_TRANSITIONS)) {
      expect(USER_COUPON_STATUS_VALUES).toContain(from);
      expect(new Set(targets).size).toBe(targets.length);
      for (const target of targets) {
        expect(USER_COUPON_STATUS_VALUES, `${from} → ${target}`).toContain(target);
      }
    }
  });
});

describe('couponStateMachine — disponibilidad', () => {
  it('sólo active está disponible para usar', () => {
    expect(AVAILABLE_STATUSES).toEqual([C.ACTIVE]);
    expect(UNAVAILABLE_STATUSES).toEqual(expect.arrayContaining([C.USED, C.EXPIRED]));
    expect(UNAVAILABLE_STATUSES).not.toContain(C.ACTIVE);
  });
});
