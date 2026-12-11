import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RESERVATION_STATUS } from '../reservation/reservationStateMachine.js';
import { Payment, PaymentStatus } from '../payment/payment.entities.js';
import { Reservation } from '../reservation/reservation.entities.js';

/**
 * Tests del job de expiración de pagos abandonados (`expirePendingPayments`).
 *
 * Cubre los dos timeouts:
 *  - pending > 1h: consulta MP y solo cancela si el cobro no está aprobado ni
 *    en proceso (si está in_process, promueve el Payment local y espera).
 *  - in_process > 2h: libera el slot (cancela el Payment y, si la reserva seguía
 *    en pendiente_pago, la expira) salvo que MP lo haya aprobado. Si MP no
 *    responde, se retiene para no liberar un slot con un cobro incierto.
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
    cancelPreference: vi.fn(),
  },
}));

import { expirePendingPayments } from './paymentPendingExpiryJob.js';
import { liberarSiVinculado } from '../reservation/reservation.controller.js';
import { reconcileAndTransition } from '../payment/payment.controller.js';
import { mercadoPagoService } from '../payment/mercadopago.service.js';

const NOW = new Date('2026-12-09T21:00:00.000Z');
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function makeReservation(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    status: RESERVATION_STATUS.PENDING_PAYMENT,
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
    createdAt: new Date(NOW.getTime() - 2 * HOUR),
    statusDetail: undefined,
    updatedAt: undefined,
    paymentId: undefined,
    ...overrides,
  };
}

function setupScenario(
  reservation: unknown,
  payment: unknown,
  candidates?: unknown[]
) {
  mocks.em.find.mockResolvedValue(candidates ?? [payment]);
  mocks.txEm.findOne.mockImplementation(async (entity: unknown, where: any) => {
    if (entity === Reservation) return reservation;
    if (entity === Payment) {
      // Guard de "ya hay un cobro APPROVED": por defecto no hay otro pago.
      if (where?.status === PaymentStatus.APPROVED) return null;
      return payment;
    }
    return null;
  });
  mocks.txEm.flush.mockResolvedValue(undefined);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.em.transactional.mockImplementation(
    async (callback: (tx: typeof mocks.txEm) => unknown) => callback(mocks.txEm)
  );
  vi.mocked(mercadoPagoService.cancelPreference).mockResolvedValue(undefined);
  vi.mocked(reconcileAndTransition).mockResolvedValue({ success: true } as never);
  vi.mocked(liberarSiVinculado).mockResolvedValue({ exito: true } as never);
});

describe('expirePendingPayments — timeout de pending (1h)', () => {
  it('reconcilia si MercadoPago informa approved y no cancela', async () => {
    const reservation = makeReservation();
    const payment = makePayment({ createdAt: new Date(NOW.getTime() - 90 * MINUTE) });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-1',
      raw: { id: 'mp-1' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.PENDING);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'approved', { id: 'mp-1' });
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('promueve a in_process y NO cancela si MercadoPago sigue en proceso', async () => {
    const reservation = makeReservation();
    const payment = makePayment({ createdAt: new Date(NOW.getTime() - 90 * MINUTE) });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      status_detail: 'pending_contingency',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(payment.statusDetail).toBe('pending_contingency');
    expect(mocks.txEm.flush).toHaveBeenCalled();
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
  });

  it('cancela si MercadoPago informa rejected', async () => {
    const reservation = makeReservation();
    const payment = makePayment({ createdAt: new Date(NOW.getTime() - 90 * MINUTE) });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'rejected',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(1);
    expect(payment.status).toBe(PaymentStatus.CANCELLED);
    expect(payment.statusDetail).toBe('Payment expired (timeout 1h)');
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-10');
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
  });
});

describe('expirePendingPayments — timeout de in_process (2h)', () => {
  it('reconcilia si MercadoPago informa approved y no cancela', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-2',
      raw: { id: 'mp-2' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'approved', { id: 'mp-2' });
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
  });

  it('libera el slot si a las 2h MercadoPago sigue in_process', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(1);
    expect(payment.status).toBe(PaymentStatus.CANCELLED);
    expect(payment.statusDetail).toBe('Payment expired (timeout 2h in_process)');
    expect(reservation.status).toBe(RESERVATION_STATUS.EXPIRED);
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-10');
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
  });

  it('cancela el pago pero NO expira si ya existe otro pago APPROVED', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
    });
    setupScenario(reservation, payment);
    const approved = makePayment({ id: 99, status: PaymentStatus.APPROVED });
    mocks.txEm.findOne.mockImplementation(async (entity: unknown, where: any) => {
      if (entity === Reservation) return reservation;
      if (entity === Payment) {
        if (where?.status === PaymentStatus.APPROVED) return approved;
        return payment;
      }
      return null;
    });
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(1);
    expect(payment.status).toBe(PaymentStatus.CANCELLED);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
  });

  it('espera (no libera) si la consulta a MercadoPago falla', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockRejectedValue(new Error('timeout'));

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('cancela el resto (balance) sin expirar una reserva en listo_pagar', async () => {
    const reservation = makeReservation({ status: RESERVATION_STATUS.READY_TO_PAY });
    const payment = makePayment({
      type: 'balance',
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(1);
    expect(payment.status).toBe(PaymentStatus.CANCELLED);
    expect(reservation.status).toBe(RESERVATION_STATUS.READY_TO_PAY);
    expect(mercadoPagoService.cancelPreference).toHaveBeenCalledWith('pref-10');
  });
});

describe('expirePendingPayments — re-check de in_process (< 2h, desde los 15 min)', () => {
  const fifteenMinutesAgo = () => new Date(NOW.getTime() - 15 * MINUTE);

  function setupInProcessScenario() {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: fifteenMinutesAgo(),
    });
    setupScenario(reservation, payment);
    return { reservation, payment };
  }

  it('reconcilia si MercadoPago informa approved', async () => {
    const { payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-3',
      raw: { id: 'mp-3' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'approved', { id: 'mp-3' });
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
  });

  it('reconcilia como rejected respetando el hold (reserva sigue pendiente_pago)', async () => {
    const { reservation, payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'rejected',
      raw: { id: 'mp-4' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'rejected', { id: 'mp-4' });
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
  });

  it('reconcilia como cancelled', async () => {
    const { payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'cancelled',
      raw: { id: 'mp-5' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'cancelled', { id: 'mp-5' });
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
  });

  it('espera si MercadoPago sigue in_process', async () => {
    const { reservation, payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('re-checkea a los 90 min (dentro de la ventana de 15 min a 2h) y espera si sigue in_process', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 90 * MINUTE),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'in_process',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('espera si MercadoPago informa authorized', async () => {
    const { reservation, payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'authorized',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('espera si MercadoPago informa pending', async () => {
    const { reservation, payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'pending',
      raw: {},
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('espera si MercadoPago no devuelve un pago (null)', async () => {
    const { reservation, payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue(null);

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });

  it('espera (mp-error-wait) si la consulta a MercadoPago falla', async () => {
    const { reservation, payment } = setupInProcessScenario();
    vi.mocked(mercadoPagoService.getPaymentStatus).mockRejectedValue(new Error('timeout'));

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reservation.status).toBe(RESERVATION_STATUS.PENDING_PAYMENT);
    expect(mercadoPagoService.getPaymentStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).not.toHaveBeenCalled();
  });
});

describe('expirePendingPayments — reserva en estado final o en curso', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('marca el pago como CONFLICT si reserva está expirada (approved)', async () => {
    const reservation = makeReservation({ status: RESERVATION_STATUS.EXPIRED });
    const payment = makePayment({ createdAt: new Date(NOW.getTime() - 90 * MINUTE) });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-9',
      raw: { id: 'mp-9' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.CONFLICT);
    expect(payment.statusDetail).toBe('Reserva en estado final, cobro huérfano');
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mercadoPagoService.cancelPreference).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).toHaveBeenCalled();
    // Nivel ERROR (no WARN): requiere revisión manual.
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('estado final'));
  });

  it('marca el pago como CANCELLED si reserva está cancelada (rejected)', async () => {
    const reservation = makeReservation({ status: RESERVATION_STATUS.CANCELLED });
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 15 * MINUTE),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'rejected',
      raw: { id: 'mp-10' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.CANCELLED);
    expect(payment.statusDetail).toBe('Reserva en estado final, pago rechazado');
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(mocks.txEm.flush).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('estado final'));
  });

  it('marca el pago como CONFLICT si reserva está en curso (approved)', async () => {
    const reservation = makeReservation({ status: RESERVATION_STATUS.IN_PROGRESS });
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 3 * HOUR),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-11',
      raw: { id: 'mp-11' },
    });

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.status).toBe(PaymentStatus.CONFLICT);
    expect(payment.statusDetail).toBe('Reserva en estado final, cobro huérfano');
    expect(reconcileAndTransition).not.toHaveBeenCalled();
    expect(reservation.status).toBe(RESERVATION_STATUS.IN_PROGRESS);
  });

  it('no cierra el pago como huérfano si la reserva admite la transición', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 15 * MINUTE),
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-12',
      raw: { id: 'mp-12' },
    });

    await expirePendingPayments(NOW);

    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
    expect(reconcileAndTransition).toHaveBeenCalledWith(1, 10, 'approved', { id: 'mp-12' });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('expirePendingPayments — límite de reintentos de reconciliación', () => {
  it('incrementa reconcileAttempts pero mantiene el pago abierto si no llegó al límite', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 15 * MINUTE),
      reconcileAttempts: 0,
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-6',
      raw: { id: 'mp-6' },
    });
    vi.mocked(reconcileAndTransition).mockResolvedValue({
      success: false,
      conflict: 'RESERVATION_IN_FINAL_STATE',
    } as never);

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.reconcileAttempts).toBe(1);
    expect(payment.status).toBe(PaymentStatus.IN_PROCESS);
  });

  it('cierra como conflict al tercer intento fallido de un cobro aprobado', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 15 * MINUTE),
      reconcileAttempts: 2,
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'approved',
      payment_id: 'mp-7',
      raw: { id: 'mp-7' },
    });
    vi.mocked(reconcileAndTransition).mockResolvedValue({
      success: false,
      conflict: 'RESERVATION_IN_FINAL_STATE',
    } as never);

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.reconcileAttempts).toBe(3);
    expect(payment.status).toBe(PaymentStatus.CONFLICT);
    expect(payment.statusDetail).toContain('Reconciliation failed after 3 attempts');
  });

  it('cierra como cancelled al tercer intento fallido de un cobro rechazado', async () => {
    const reservation = makeReservation();
    const payment = makePayment({
      status: PaymentStatus.IN_PROCESS,
      createdAt: new Date(NOW.getTime() - 15 * MINUTE),
      reconcileAttempts: 2,
    });
    setupScenario(reservation, payment);
    vi.mocked(mercadoPagoService.getPaymentStatus).mockResolvedValue({
      status: 'rejected',
      raw: { id: 'mp-8' },
    });
    vi.mocked(reconcileAndTransition).mockResolvedValue({
      success: false,
      conflict: 'RESERVATION_IN_FINAL_STATE',
    } as never);

    const cancelled = await expirePendingPayments(NOW);

    expect(cancelled).toBe(0);
    expect(payment.reconcileAttempts).toBe(3);
    expect(payment.status).toBe(PaymentStatus.CANCELLED);
    expect(payment.statusDetail).toContain('Reconciliation failed after 3 attempts');
  });
});
