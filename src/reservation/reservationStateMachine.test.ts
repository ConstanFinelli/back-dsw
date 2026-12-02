import { describe, expect, it } from 'vitest';
import {
  FINAL_STATUSES,
  PAYMENT_HOLD_MINUTES,
  RELEASED_STATUSES,
  RESERVATION_STATUS as S,
  STATUS_VALUES,
  VALID_TRANSITIONS,
  addMinutes,
  isFinalStatus,
  isValidTransition,
} from './reservationStateMachine.js';

/**
 * Test 1 — Máquina de estados de reservas.
 *
 * Valida el modelo de transiciones que protege los invariantes del dominio:
 * ciclo de vida del turno, cancelaciones, estados terminales y estados que
 * liberan el slot (alineados con el índice único parcial de la migración).
 */

describe('reservationStateMachine — transiciones válidas', () => {
  it('permite el ciclo de vida completo pendiente_pago → confirmada → listo_pagar → en curso → completada', () => {
    const lifecycle = [
      S.PENDING_PAYMENT,
      S.CONFIRMED,
      S.READY_TO_PAY,
      S.IN_PROGRESS,
      S.COMPLETED,
    ];

    for (let i = 0; i < lifecycle.length - 1; i += 1) {
      expect(
        isValidTransition(lifecycle[i], lifecycle[i + 1]),
        `${lifecycle[i]} → ${lifecycle[i + 1]}`
      ).toBe(true);
    }
  });

  it('permite confirmada → en curso (pago total directo, sin pasar por listo_pagar)', () => {
    expect(isValidTransition(S.CONFIRMED, S.IN_PROGRESS)).toBe(true);
  });

  it('permite expirar o rechazar el pago desde pendiente_pago', () => {
    expect(isValidTransition(S.PENDING_PAYMENT, S.EXPIRED)).toBe(true);
    expect(isValidTransition(S.PENDING_PAYMENT, S.PAYMENT_REJECTED)).toBe(true);
  });

  it('permite marcar ausente desde confirmada, listo_pagar y en curso', () => {
    expect(isValidTransition(S.CONFIRMED, S.ABSENT)).toBe(true);
    expect(isValidTransition(S.READY_TO_PAY, S.ABSENT)).toBe(true);
    expect(isValidTransition(S.IN_PROGRESS, S.ABSENT)).toBe(true);
  });
});

describe('reservationStateMachine — cancelación', () => {
  it('permite cancelar desde pendiente_pago, confirmada y listo_pagar', () => {
    expect(isValidTransition(S.PENDING_PAYMENT, S.CANCELLED)).toBe(true);
    expect(isValidTransition(S.CONFIRMED, S.CANCELLED)).toBe(true);
    expect(isValidTransition(S.READY_TO_PAY, S.CANCELLED)).toBe(true);
  });

  it('no permite cancelar una reserva en curso o ya completada', () => {
    expect(isValidTransition(S.IN_PROGRESS, S.CANCELLED)).toBe(false);
    expect(isValidTransition(S.COMPLETED, S.CANCELLED)).toBe(false);
  });
});

describe('reservationStateMachine — transiciones inválidas', () => {
  it('no permite saltear estados del ciclo de pago', () => {
    expect(isValidTransition(S.PENDING_PAYMENT, S.READY_TO_PAY)).toBe(false);
    expect(isValidTransition(S.PENDING_PAYMENT, S.IN_PROGRESS)).toBe(false);
    expect(isValidTransition(S.PENDING_PAYMENT, S.COMPLETED)).toBe(false);
    expect(isValidTransition(S.CONFIRMED, S.COMPLETED)).toBe(false);
  });

  it('no permite retroceder a estados anteriores', () => {
    expect(isValidTransition(S.CONFIRMED, S.PENDING_PAYMENT)).toBe(false);
    expect(isValidTransition(S.READY_TO_PAY, S.CONFIRMED)).toBe(false);
    expect(isValidTransition(S.IN_PROGRESS, S.READY_TO_PAY)).toBe(false);
    expect(isValidTransition(S.COMPLETED, S.IN_PROGRESS)).toBe(false);
  });

  it('no permite transiciones desde estados terminales', () => {
    for (const finalStatus of FINAL_STATUSES) {
      for (const target of STATUS_VALUES) {
        expect(
          isValidTransition(finalStatus, target),
          `${finalStatus} → ${target}`
        ).toBe(false);
      }
    }
  });

  it('no permite transiciones identidad ni estados desconocidos', () => {
    for (const status of STATUS_VALUES) {
      expect(isValidTransition(status, status), `${status} → ${status}`).toBe(false);
    }

    expect(isValidTransition('estado_inexistente', S.CONFIRMED)).toBe(false);
    expect(isValidTransition(S.CONFIRMED, 'estado_inexistente')).toBe(false);
  });
});

describe('reservationStateMachine — estados terminales y liberación de slot', () => {
  it('considera terminales a completada, cancelada, ausente, expirada y pago_rechazado', () => {
    expect(isFinalStatus(S.COMPLETED)).toBe(true);
    expect(isFinalStatus(S.CANCELLED)).toBe(true);
    expect(isFinalStatus(S.ABSENT)).toBe(true);
    expect(isFinalStatus(S.EXPIRED)).toBe(true);
    expect(isFinalStatus(S.PAYMENT_REJECTED)).toBe(true);
  });

  it('no considera terminales a los estados intermedios', () => {
    expect(isFinalStatus(S.PENDING_PAYMENT)).toBe(false);
    expect(isFinalStatus(S.CONFIRMED)).toBe(false);
    expect(isFinalStatus(S.READY_TO_PAY)).toBe(false);
    expect(isFinalStatus(S.IN_PROGRESS)).toBe(false);
  });

  it('sólo los estados que liberan el slot son terminales (consistencia con el índice único)', () => {
    for (const status of RELEASED_STATUSES) {
      expect(isFinalStatus(status), `${status} debe ser terminal`).toBe(true);
    }

    expect(RELEASED_STATUSES).toEqual(
      expect.arrayContaining([S.CANCELLED, S.EXPIRED, S.PAYMENT_REJECTED])
    );
    // Estados terminales que NO liberan el slot (el turno se jugó / se perdió).
    expect(RELEASED_STATUSES).not.toContain(S.COMPLETED);
    expect(RELEASED_STATUSES).not.toContain(S.ABSENT);
  });

  it('define exactamente un estado destino por arista declarada', () => {
    for (const [from, targets] of Object.entries(VALID_TRANSITIONS)) {
      expect(new Set(targets).size, `${from} tiene destinos duplicados`).toBe(targets.length);
      for (const target of targets) {
        expect(STATUS_VALUES).toContain(target);
      }
    }
  });
});

describe('reservationStateMachine — utilidades de tiempo', () => {
  it('addMinutes suma minutos sin mutar la fecha original', () => {
    const base = new Date('2026-01-01T10:00:00.000Z');
    const result = addMinutes(base, 10);

    expect(result.toISOString()).toBe('2026-01-01T10:10:00.000Z');
    expect(base.toISOString()).toBe('2026-01-01T10:00:00.000Z');
  });

  it('el hold de pago es de 10 minutos', () => {
    expect(PAYMENT_HOLD_MINUTES).toBe(10);
  });
});
