import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RESERVATION_STATUS } from '../reservation/reservationStateMachine.js';
import { PaymentStatus } from '../payment/payment.entities.js';

/**
 * Tests del job de expiración de holds (`expirePendingReservations`).
 *
 * Foco: la decisión es conservadora. El slot solo se libera si MercadoPago
 * confirma que no hay un cobro en camino, la preferencia venció y el check
 * final no encuentra un pago aprobado. Se cubren los hallazgos de la auditoría:
 * estados `in_process`/`authorized`, múltiples `Payment` y verificación de
 * expiración de la preferencia.
 */

const mocks = vi.hoisted(() => {
  const txEm = {
    findOne: vi.fn(),
    find: vi.fn(),
    flush: vi.fn(),
  };
  const em = {
    find: vi.fn(),
    transactional: vi.fn(async (callback: (tx: typeof txEm) => unknown) => callback(txEm)),
  };
  return { em, txEm };
});

vi.mock('../shared/db/orm.js', () => ({
  default: { em: { fork: () => mocks.em } },
}));

vi.mock('../reservation/reservation.controller.js', () => ({
  liberarSiVinculado: vi.fn(),
}));

vi.mock('../payment/payment.controller.js', () => ({
  reconcileAndTransition: vi.fn(),
}));

vi.mock('../payment/mercadopago.service.js', () => ({
  mercadoPagoService: {
    getPaymentStatus: vi.fn(),
    getPaymentByExternalReference: vi.fn(),
    cancelPreference: vi.fn(),
  },
  isPreferenceExpiredInMP: vi.fn(),
  selectPaymentCandidate: vi.fn(),
}));

import { expirePendingReservations } from './reservationExpiryJob.js';
import { liberarSiVinculado } from '../reservation/reservation.controller.js';
import { reconcileAndTransition } from '../payment/payment.controller.js';
import {
  isPreferenceExpiredInMP,
  mercadoPagoService,
} from '../payment/mercadopago.service.js';

const NOW = new Date('2026-12-09T21:00:00.000Z');

function makeReservation(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    status: RESERVATION_STATUS.PENDING_PAYMENT,
    paymentExpiresAt: new Date(NOW.getTime() - 60_000),
    userCoupon: null,
    ...overrides,
  };
}

function makePayment(overrides: Record<string, unknown> = {}) {
  return {
    id: 10,
    reservation: { id: 1 },
    type: 'deposit',
    amount: 1000,
    status: PaymentStatus.PENDING,
    preferenceId: 'pref-10',
    createdAt: new Date(NOW.getTime() - 5 * 60_000),
    ...overrides,
  };
}

function setupScenario(reservation: unknown, payments: unknown[], candidates?: unknown[]) {
  mocks.em.find.mockResolvedValue(candidates ?? [reservation]);
  mocks.txEm.findOne.mockResolvedValue(reservation);
  mocks.txEm.find.mockResolvedValue(payments);
  mocks.txEm.flush.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.em.transactional.mockImplementation(
    async (callback: (tx: typeof mocks.txEm) => unknown) => callback(mocks.txEm)
  );
  vi.mocked(mercadoPagoService.cancelPreference).mockResolvedValue(undefined);
  vi.mocked(reconcileAndTransition).mockResolvedValue({ success: true } as never);
});

describe('expirePendingReservations — decisión conservadora', () => {
  it('NO expira ni cancela si MercadoPago informa in_process', async () => {
    const reservation = makeReservation();
    const payment = makePayment();
    setupScenario(reservation, [payment]);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      raw: {},
    });

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(reconcileAndTransition).not.toHaveBeenCalled();
  });

  it('NO expira ni cancela si MercadoPago informa authorized', async () => {
    const reservation = makeReservation();
    const payment = makePayment();
    setupScenario(reservation, [payment]);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'authorized',
      raw: {},
    });

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
  });

  it('NO expira si la preferencia todavía no venció en MercadoPago', async () => {
    const reservation = makeReservation();
    const payment = makePayment();
    setupScenario(reservation, [payment]);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'pending',
      raw: {},
    });
    vi.mocked(isPreferenceExpiredInMP).mockResolvedValue(false);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
  });

  it('NO expira si la consulta a MercadoPago falla', async () => {
    const reservation = makeReservation();
    const payment = makePayment();
    setupScenario(reservation, [payment]);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockRejectedValue(new Error('timeout'));

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.PENDING);
  });

  it('reconcilia el cobro aprobado y no expira aunque haya varios Payments', async () => {
    const reservation = makeReservation();
    const newerPending = makePayment({
      id: 21,
      preferenceId: 'pref-21',
      createdAt: new Date(NOW.getTime() - 1 * 60_000),
    });
    const olderApproved = makePayment({
      id: 20,
      preferenceId: 'pref-20',
      status: PaymentStatus.APPROVED,
      createdAt: new Date(NOW.getTime() - 8 * 60_000),
    });
    setupScenario(reservation, [newerPending, olderApproved]);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 20, 'approved', {});
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-21');
    expect(mercadoPagoService.getPaymentStatus).not.toHaveBeenCalled();
  });

  it('reconcilia si el check final encuentra un pago aprobado', async () => {
    const reservation = makeReservation();
    const payment = makePayment();
    setupScenario(reservation, [payment]);
    // Primer consulta: pending. Check final: approved.
    vi.mocked(mercadoPagoService.getPaymentStatus)
      .mockResolvedValueOnce({ status: 'pending', raw: {} })
      .mockResolvedValueOnce({ status: 'approved', payment_id: 'mp-1', raw: { id: 'mp-1' } });
    vi.mocked(isPreferenceExpiredInMP).mockResolvedValue(true);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'approved', { id: 'mp-1' });
  });

  it('expira y cancela todos los Payments pending cuando hay certeza total', async () => {
    const reservation = makeReservation();
    const paymentA = makePayment({ id: 10, preferenceId: 'pref-10' });
    const paymentB = makePayment({
      id: 11,
      preferenceId: 'pref-11',
      createdAt: new Date(NOW.getTime() - 4 * 60_000),
    });
    setupScenario(reservation, [paymentA, paymentB]);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'pending',
      raw: {},
    });
    vi.mocked(isPreferenceExpiredInMP).mockResolvedValue(true);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(1);
    expect(reservation.status).toBe(RESERVATION_STATUS.EXPIRED);
    expect(paymentA.status).toBe(PaymentStatus.CANCELLED);
    expect(paymentB.status).toBe(PaymentStatus.CANCELLED);
    expect(mocks.txEm.flush).toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-10');
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-11');
    expect(reconcileAndTransition).not.toHaveBeenCalled();
  });

  it('expira si no hay ningún pago activo', async () => {
    const reservation = makeReservation();
    setupScenario(reservation, []);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(1);
    expect(reservation.status).toBe(RESERVATION_STATUS.EXPIRED);
    expect(mercadoPagoService.getPaymentStatus).not.toHaveBeenCalled();
    expect(liberarSiVinculado).not.toHaveBeenCalled();
  });

  it('NO expira ni cancela si el Payment local está in_process', async () => {
    const reservation = makeReservation();
    const payment = makePayment({ status: PaymentStatus.IN_PROCESS });
    setupScenario(reservation, [payment]);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
    expect(mercadoPagoService.getPaymentStatus).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(reconcileAndTransition).not.toHaveBeenCalled();
  });

  it('reconcilia el pago APPROVED y espera el IN_PROCESS de la misma reserva', async () => {
    const reservation = makeReservation();
    const inProcess = makePayment({
      id: 21,
      preferenceId: 'pref-21',
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 1 * 60_000),
    });
    const approved = makePayment({
      id: 20,
      preferenceId: 'pref-20',
      status: PaymentStatus.APPROVED,
      createdAt: new Date(NOW.getTime() - 8 * 60_000),
    });
    setupScenario(reservation, [inProcess, approved]);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 20, 'approved', {});
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-21');
    expect(mercadoPagoService.getPaymentStatus).not.toHaveBeenCalled();
  });

  it('espera un Payment in_process sin preferencia en lugar de expirar', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      preferenceId: undefined,
    });
    setupScenario(reservation, [payment]);

    const expired = await expirePendingReservations(NOW);

    expect(expired).toBe(0);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(mercadoPagoService.getPaymentStatus).not.toHaveBeenCalled();
    expect(mercadoPagoService.getPaymentByExternalReference).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });
});
