import cron from 'node-cron';
import { LockMode, type EntityManager } from '@mikro-orm/core';
import orm from '../shared/db/orm.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { Payment, PaymentStatus } from '../payment/payment.entities.js';
import { RESERVATION_STATUS } from '../reservation/reservationStateMachine.js';
import { liberarSiVinculado } from '../reservation/reservation.controller.js';
import {
  isPreferenceExpiredInMP,
  mercadoPagoService,
  selectPaymentCandidate,
  type MercadoPagoPaymentStatus,
} from '../payment/mercadopago.service.js';
import { reconcileAndTransition } from '../payment/payment.controller.js';

/**
 * Estados de `Payment` que indican un cobro en curso o ya acreditado. Mientras
 * exista uno de estos, la reserva NO se expira sin antes averiguar el estado
 * real del cobro en MercadoPago.
 *
 * `in_process` se incluye para que la reserva se lockee junto con su pago y se
 * evalúe explícitamente (ver la rama de `inProcessLocal`): un pago iniciado en
 * MercadoPago puede acreditarse y no debe perderse por liberar el slot.
 */
const ACTIVE_PAYMENT_STATUSES: PaymentStatus[] = [
  PaymentStatus.PENDING,
  PaymentStatus.IN_PROCESS,
  PaymentStatus.APPROVED,
  PaymentStatus.CONFLICT,
];

/**
 * Estados remotos de MercadoPago que garantizan que por esta preferencia no va
 * a entrar un cobro. Cualquier otro estado (`in_process`, `authorized`,
 * `in_mediation`, `refunded`, `charged_back` o uno desconocido) se trata como
 * "el pago todavía puede llegar" y se espera: es preferible retener el slot un
 * ciclo más antes que liberarlo con un cobro en camino.
 */
const NON_CHARGEABLE_REMOTE_STATUSES = new Set([
  'pending',
  'rejected',
  'cancelled',
  'not-found',
]);

/**
 * Resultado interno de la evaluación de una reserva. Toda la I/O de red se
 * resuelve en el preflight (fuera de la transacción); la transacción solo
 * revalida lo local, verifica coherencia y escribe.
 *
 * `duplicatePreferenceIds` son preferencias pendientes de la misma reserva que
 * quedan pagables después de reconciliar un cobro aprobado (p. ej. doble
 * submit). Se invalidan best-effort fuera de la transacción para evitar un
 * segundo cobro sobre una reserva ya abonada.
 */
type ExpiryOutcome =
  | {
      action: 'expired';
      preferenceIds: string[];
      cancelledPayments: number;
    }
  | {
      action: 'skipped';
      reason: string;
      paymentId?: number;
      remoteStatus?: string;
      preferenceId?: string;
      message?: string;
    }
  | {
      action: 'reconcile-approved';
      paymentId: number;
      mpPayload: unknown;
      duplicatePreferenceIds: string[];
      /** `local`: el Payment ya estaba APPROVED; `remote`: MP lo informó. */
      source: 'local' | 'remote';
      remotePaymentId?: string;
    };

/**
 * Resultado del preflight por reserva (se ejecuta ANTES de abrir la
 * transacción y de tomar cualquier lock).
 *
 * - `no-remote-needed`: la decisión sale solo con datos locales (pago approved,
 *   pago in_process o sin pagos pending). No se consultó MercadoPago.
 * - `snapshot`: se consultó MercadoPago y se congeló todo lo necesario para que
 *   la transacción replique la decisión sin volver a llamar a la API.
 * - `remote-error`: la consulta falló. El preflight nunca relanza: transporta
 *   el error para que el llamador decida (fail-safe conservador: no expirar).
 */
type PreflightResult =
  | { kind: 'no-remote-needed' }
  | { kind: 'snapshot'; snapshot: ReservationPreflightSnapshot }
  | {
      kind: 'remote-error';
      message: string;
      phase: 'status' | 'preference' | 'final-check';
      paymentId?: number;
    };

/**
 * Foto de las lecturas a MercadoPago hechas para una reserva.
 *
 * Los estados se separan por origen para replicar exactamente la decisión
 * previa sin repetir HTTP con el lock tomado:
 * - `remoteStatuses` / `rawPayloads`: pagos pending CON preferencia (read #1).
 * - `fallbackStatuses` / `fallbackRawPayloads`: pagos pending SIN preferencia
 *   (read #1, búsqueda por `external_reference`).
 * - `expiredPreferenceIds`: preferencias confirmadas como vencidas (read #2).
 * - `finalStatuses`: segundo barrido de estado por pago (read #3, check final).
 *   Se mantiene aparte de `remoteStatuses` para que el `statusDetail` de la
 *   cancelación siga usando la primera lectura, igual que antes.
 * - `approvedCandidate`: si cualquiera de las lecturas vio un cobro aprobado.
 */
interface ReservationPreflightSnapshot {
  remoteStatuses: Map<number, MercadoPagoPaymentStatus | null>;
  rawPayloads: Map<number, Record<string, unknown>>;
  fallbackStatuses: Map<number, MercadoPagoPaymentStatus | null>;
  fallbackRawPayloads: Map<number, Record<string, unknown>>;
  expiredPreferenceIds: Set<string>;
  finalStatuses: Map<number, MercadoPagoPaymentStatus | null>;
  finalCheckPerformed: boolean;
  /** Preferencias de pagos pending/in_process (posibles duplicados). */
  duplicatePreferenceIds: string[];
  approvedCandidate?: {
    payment: Payment;
    raw: Record<string, unknown>;
    duplicatePreferenceIds: string[];
    source: 'local' | 'remote';
    remotePaymentId?: string;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Firma estable (id + estado) del conjunto de pagos activos de una reserva.
 *
 * Se usa como guard de coherencia: si entre el preflight (sin lock) y la
 * transacción (con lock) apareció un Payment nuevo o uno cambió de estado, el
 * snapshot quedó obsoleto y la decisión se posterga al próximo tick.
 */
function paymentSetSignature(
  payments: ReadonlyArray<{ id: number; status: PaymentStatus }>
): string {
  return payments
    .map((payment) => `${payment.id}:${payment.status}`)
    .sort()
    .join('|');
}

/** Preferencias de pagos que todavía pueden recibir/reterner un cobro. */
function pendingAndInProcessPreferenceIds(payments: Payment[]): string[] {
  return payments
    .filter(
      (payment) =>
        payment.status === PaymentStatus.PENDING ||
        payment.status === PaymentStatus.IN_PROCESS
    )
    .map((payment) => payment.preferenceId)
    .filter((preferenceId): preferenceId is string => !!preferenceId);
}

/** Guarda el resultado de la read #1 en el mapa que corresponde al pago. */
function storeRemoteStatus(
  snapshot: ReservationPreflightSnapshot,
  payment: Payment,
  remote: MercadoPagoPaymentStatus | null
): void {
  if (payment.preferenceId) {
    snapshot.remoteStatuses.set(payment.id, remote);
    if (remote) snapshot.rawPayloads.set(payment.id, remote.raw);
  } else {
    snapshot.fallbackStatuses.set(payment.id, remote);
    if (remote) snapshot.fallbackRawPayloads.set(payment.id, remote.raw);
  }
}

/** Estado remoto de la read #1 (o `null` si no se consultó / no se halló). */
function snapshotStatusFor(
  snapshot: ReservationPreflightSnapshot,
  payment: Payment
): MercadoPagoPaymentStatus | null {
  const statuses = payment.preferenceId
    ? snapshot.remoteStatuses
    : snapshot.fallbackStatuses;
  return statuses.get(payment.id) ?? null;
}

/** Payload crudo de la read #1, con fallback al `remote` recibido. */
function snapshotRawPayloadFor(
  snapshot: ReservationPreflightSnapshot,
  payment: Payment,
  remote: MercadoPagoPaymentStatus | null
): Record<string, unknown> {
  const payloads = payment.preferenceId
    ? snapshot.rawPayloads
    : snapshot.fallbackRawPayloads;
  return payloads.get(payment.id) ?? remote?.raw ?? {};
}

/**
 * Construye el candidato aprobado a partir de una lectura remota.
 *
 * Las preferencias duplicadas excluyen la del propio pago aprobado: esa
 * preferencia ya cobró y no debe volver a invalidarse.
 */
function buildRemoteApprovedCandidate(
  snapshot: ReservationPreflightSnapshot,
  payment: Payment,
  remote: MercadoPagoPaymentStatus
): NonNullable<ReservationPreflightSnapshot['approvedCandidate']> {
  return {
    payment,
    raw: snapshotRawPayloadFor(snapshot, payment, remote),
    duplicatePreferenceIds: snapshot.duplicatePreferenceIds.filter(
      (preferenceId) => preferenceId !== payment.preferenceId
    ),
    source: 'remote',
    remotePaymentId: remote.payment_id,
  };
}

/**
 * Consulta MercadoPago FUERA de la transacción y congela la información
 * necesaria para decidir sobre la reserva.
 *
 * Con los locks `PESSIMISTIC_WRITE` tomados, cada request a la API (hasta ~40s)
 * bloquea el polling y los webhooks de la misma reserva. Por eso el job hace
 * todo el trabajo de red acá, con lecturas sin lock, y dentro de la
 * transacción solo revalida estado local y escribe.
 *
 * Orden de lecturas (se replica en la transacción desde el snapshot):
 * 1. Estado remoto de cada pago pending. Si alguno está aprobado, se
 *    cortocircuita con `approvedCandidate`. Si el estado no garantiza que no
 *    va a entrar un cobro (`in_process`, `authorized`, etc.), se cortocircuita
 *    con el snapshot.
 * 2. Expiración de cada preferencia pending. Si alguna sigue vigente, se
 *    cortocircuita con el snapshot.
 * 3. Check final intencional: aun con las preferencias vencidas se vuelve a
 *    consultar MP por cada pago pending para descartar una carrera con el
 *    cobro. Es un segundo read deliberado, no un duplicado del primero.
 *
 * Fail-safe: cualquier error se transporta como `remote-error` (nunca se
 * relanza) para que el job conserve la reserva y reintente en el próximo tick.
 */
async function preflightReservation(
  reservation: Reservation,
  activePayments: Payment[],
  now: Date
): Promise<PreflightResult> {
  const duplicatePreferenceIds = pendingAndInProcessPreferenceIds(activePayments);

  /**
   * Consulta a MercadoPago de un pago pending (con o sin preferencia).
   *
   * Se define dentro del preflight para que TODA la I/O de red de este job
   * quede concentrada en esta función, fuera de cualquier transacción.
   */
  const readRemoteStatus = async (
    payment: Payment
  ): Promise<MercadoPagoPaymentStatus | null> => {
    const match = { amount: Number(payment.amount), type: payment.type };
    if (payment.preferenceId) {
      return mercadoPagoService.getPaymentStatus(payment.preferenceId, match);
    }

    const remotePayments = await mercadoPagoService.getPaymentByExternalReference(
      reservation.id
    );
    return selectPaymentCandidate(remotePayments, match);
  };

  const snapshot: ReservationPreflightSnapshot = {
    remoteStatuses: new Map(),
    rawPayloads: new Map(),
    fallbackStatuses: new Map(),
    fallbackRawPayloads: new Map(),
    expiredPreferenceIds: new Set(),
    finalStatuses: new Map(),
    finalCheckPerformed: false,
    duplicatePreferenceIds,
  };

  try {
    const approvedLocal = activePayments.find(
      (payment) => payment.status === PaymentStatus.APPROVED
    );
    const inProcessLocal = activePayments.find(
      (payment) => payment.status === PaymentStatus.IN_PROCESS
    );
    const pendingPayments = activePayments.filter(
      (payment) => payment.status === PaymentStatus.PENDING
    );

    if (approvedLocal) {
      // Cobro real ya registrado: no hace falta consultar MercadoPago.
      snapshot.approvedCandidate = {
        payment: approvedLocal,
        raw: approvedLocal.rawPayload ?? {},
        duplicatePreferenceIds,
        source: 'local',
      };
      return { kind: 'snapshot', snapshot };
    }

    if (inProcessLocal) {
      // Hay un cobro iniciado en MercadoPago que todavía puede acreditarse.
      // NO se expira ni se cancela: el polling lo reconciliará cuando MP lo
      // resuelva y `paymentPendingExpiryJob` libera el slot a las 2 horas si
      // MP nunca lo confirma.
      return { kind: 'no-remote-needed' };
    }

    if (pendingPayments.length === 0) {
      return { kind: 'no-remote-needed' };
    }

    // Read #1: estado remoto de cada pago pending.
    for (const payment of pendingPayments) {
      let remote: MercadoPagoPaymentStatus | null;
      try {
        remote = await readRemoteStatus(payment);
      } catch (error) {
        return {
          kind: 'remote-error',
          message: errorMessage(error),
          phase: 'status',
          paymentId: payment.id,
        };
      }

      storeRemoteStatus(snapshot, payment, remote);

      const remoteStatus = remote?.status ?? 'not-found';
      if (remoteStatus === 'approved') {
        snapshot.approvedCandidate = buildRemoteApprovedCandidate(
          snapshot,
          payment,
          remote!
        );
        return { kind: 'snapshot', snapshot };
      }

      if (!NON_CHARGEABLE_REMOTE_STATUSES.has(remoteStatus)) {
        // `in_process`/`authorized` y cualquier estado incierto: el pago
        // todavía puede acreditarse. No se expira y NO se cancela el Payment
        // (hacerlo dejaría un cobro huérfano si MP lo aprueba después).
        return { kind: 'snapshot', snapshot };
      }
    }

    // Read #2: sin cobro, pero el link debe estar vencido para que no pueda
    // pagarse después de liberar el slot.
    for (const payment of pendingPayments) {
      if (!payment.preferenceId) continue;

      let preferenceExpired: boolean;
      try {
        preferenceExpired = await isPreferenceExpiredInMP(payment.preferenceId);
      } catch (error) {
        return {
          kind: 'remote-error',
          message: errorMessage(error),
          phase: 'preference',
          paymentId: payment.id,
        };
      }

      if (!preferenceExpired) {
        return { kind: 'snapshot', snapshot };
      }

      snapshot.expiredPreferenceIds.add(payment.preferenceId);
    }

    // Read #3: check final. Aun con las preferencias vencidas se confirma
    // contra MP que no hay un pago aprobado (carrera entre la verificación y
    // el cobro). Es un segundo read intencional.
    snapshot.finalCheckPerformed = true;
    for (const payment of pendingPayments) {
      let remote: MercadoPagoPaymentStatus | null;
      try {
        remote = await readRemoteStatus(payment);
      } catch (error) {
        return {
          kind: 'remote-error',
          message: errorMessage(error),
          phase: 'final-check',
          paymentId: payment.id,
        };
      }

      snapshot.finalStatuses.set(payment.id, remote);

      const remoteStatus = remote?.status ?? 'not-found';
      if (remoteStatus === 'approved') {
        // El payload del check final es el de ESTA lectura: `rawPayloads`
        // guarda la primera y no debe usarse acá.
        snapshot.approvedCandidate = {
          payment,
          raw: remote!.raw,
          duplicatePreferenceIds: snapshot.duplicatePreferenceIds.filter(
            (preferenceId) => preferenceId !== payment.preferenceId
          ),
          source: 'remote',
          remotePaymentId: remote!.payment_id,
        };
        return { kind: 'snapshot', snapshot };
      }

      if (!NON_CHARGEABLE_REMOTE_STATUSES.has(remoteStatus)) {
        return { kind: 'snapshot', snapshot };
      }
    }

    return { kind: 'snapshot', snapshot };
  } catch (error) {
    // Fail-safe global: el preflight nunca relanza.
    return {
      kind: 'remote-error',
      message: errorMessage(error),
      phase: 'status',
    };
  }
}

/**
 * Replica, en memoria y sin I/O, la decisión tomada por el preflight.
 *
 * La transacción la usa para no volver a consultar MercadoPago con el lock
 * tomado: todos los estados remotos y las expiraciones ya vienen congelados en
 * el snapshot. El orden de recorrido es el mismo del preflight para que los
 * motivos de skip sean idénticos a los de la versión previa.
 */
function decideFromSnapshot(
  snapshot: ReservationPreflightSnapshot,
  pendingPayments: Payment[]
): ExpiryOutcome {
  if (snapshot.approvedCandidate) {
    const candidate = snapshot.approvedCandidate;
    return {
      action: 'reconcile-approved',
      paymentId: candidate.payment.id,
      mpPayload: candidate.raw,
      duplicatePreferenceIds: candidate.duplicatePreferenceIds,
      source: candidate.source,
      remotePaymentId: candidate.remotePaymentId,
    };
  }

  // Read #1: si algún pago puede acreditarse, se espera; si alguna preferencia
  // no venció, también.
  for (const payment of pendingPayments) {
    const remote = snapshotStatusFor(snapshot, payment);
    const remoteStatus = remote?.status ?? 'not-found';

    if (remoteStatus === 'approved') {
      // Defensivo: el preflight ya lo habría registrado como candidato.
      return {
        action: 'reconcile-approved',
        paymentId: payment.id,
        mpPayload: remote?.raw ?? {},
        duplicatePreferenceIds: snapshot.duplicatePreferenceIds.filter(
          (preferenceId) => preferenceId !== payment.preferenceId
        ),
        source: 'remote',
        remotePaymentId: remote?.payment_id,
      };
    }

    if (!NON_CHARGEABLE_REMOTE_STATUSES.has(remoteStatus)) {
      return {
        action: 'skipped',
        reason: `mp-${remoteStatus}`,
        paymentId: payment.id,
      };
    }

    if (
      payment.preferenceId &&
      !snapshot.expiredPreferenceIds.has(payment.preferenceId)
    ) {
      return {
        action: 'skipped',
        reason: 'preference-not-expired',
        paymentId: payment.id,
        remoteStatus,
        preferenceId: payment.preferenceId,
      };
    }
  }

  // Read #3: mismo criterio que el primer barrido sobre el check final.
  if (snapshot.finalCheckPerformed) {
    for (const payment of pendingPayments) {
      const remote = snapshot.finalStatuses.get(payment.id) ?? null;
      const remoteStatus = remote?.status ?? 'not-found';

      if (remoteStatus === 'approved') {
        return {
          action: 'reconcile-approved',
          paymentId: payment.id,
          mpPayload: remote?.raw ?? {},
          duplicatePreferenceIds: snapshot.duplicatePreferenceIds.filter(
            (preferenceId) => preferenceId !== payment.preferenceId
          ),
          source: 'remote',
          remotePaymentId: remote?.payment_id,
        };
      }

      if (!NON_CHARGEABLE_REMOTE_STATUSES.has(remoteStatus)) {
        return {
          action: 'skipped',
          reason: `mp-final-${remoteStatus}`,
          paymentId: payment.id,
        };
      }
    }
  }

  // Certeza: no hay cobro aprobado, todas las preferencias expiraron y el
  // check final no encontró un pago aprobado. Se libera el slot.
  return {
    action: 'expired',
    preferenceIds: [...snapshot.expiredPreferenceIds],
    cancelledPayments: pendingPayments.length,
  };
}

/**
 * Loguea los skips decididos por el preflight o por el guard de coherencia.
 *
 * Se hace después del commit (o del skip) para que la transacción quede
 * reducida a revalidación local + writes.
 */
function logSkippedReservation(
  reservationId: number,
  outcome: Extract<ExpiryOutcome, { action: 'skipped' }>
): void {
  const { reason } = outcome;

  if (reason === 'in-process-awaiting') {
    console.log(
      `[reservation-expiry] Reserva ${reservationId}: Payment ${outcome.paymentId} IN_PROCESS con hold vencido; el cobro puede acreditarse. NO se expira ni se cancela, se espera la reconciliación.`
    );
    return;
  }

  if (reason === 'preference-not-expired') {
    console.log(
      `[reservation-expiry] Reserva ${reservationId}: Payment ${outcome.paymentId} sin cobro (MP '${
        outcome.remoteStatus ?? 'not-found'
      }'), pero la preferencia ${outcome.preferenceId} todavía no está expirada en MercadoPago (expires:true + expiration_date_to). NO se expira, se reintenta.`
    );
    return;
  }

  if (reason === 'preflight-stale') {
    console.log(
      `[reservation-expiry] Reserva ${reservationId}: el conjunto de pagos activos cambió entre el preflight y la transacción; se posterga al próximo tick.`
    );
    return;
  }

  if (reason === 'mp-final-check-error') {
    console.warn(
      `[reservation-expiry] Reserva ${reservationId}: falló el check final a MercadoPago para Payment ${
        outcome.paymentId ?? 'desconocido'
      } (${outcome.message}); NO se expira, se reintenta en el próximo tick.`
    );
    return;
  }

  if (reason === 'mp-error') {
    console.warn(
      `[reservation-expiry] Reserva ${reservationId}: falló la consulta a MercadoPago para Payment ${
        outcome.paymentId ?? 'desconocido'
      } (${outcome.message}); NO se expira, se reintenta en el próximo tick.`
    );
    return;
  }

  if (reason.startsWith('mp-final-')) {
    console.log(
      `[reservation-expiry] Reserva ${reservationId}: MercadoPago informa '${reason.slice(
        'mp-final-'.length
      )}' para Payment ${
        outcome.paymentId
      } en el check final; el pago puede acreditarse. NO se expira ni se cancela, se espera la reconciliación del polling.`
    );
    return;
  }

  if (reason.startsWith('mp-')) {
    console.log(
      `[reservation-expiry] Reserva ${reservationId}: MercadoPago informa '${reason.slice(
        3
      )}' para Payment ${
        outcome.paymentId
      }; el pago puede acreditarse. NO se expira ni se cancela, se espera la reconciliación del polling.`
    );
  }
}

/**
 * Marca la reserva como expirada y libera el cupón vinculado (si existía).
 * Debe llamarse dentro de la transacción que ya tiene el lock de la reserva.
 */
async function expireReservation(
  txEm: EntityManager,
  reservation: Reservation
): Promise<void> {
  reservation.status = RESERVATION_STATUS.EXPIRED;
  await txEm.flush();

  // La reserva ya está expirada (no cuenta como activa en la verificación).
  if (reservation.userCoupon) {
    await liberarSiVinculado(reservation.id, reservation.userCoupon?.id, txEm);
  }
}

/**
 * Invalida en MercadoPago las preferencias indicadas, best-effort y fuera del
 * lock. Un fallo no revierte la decisión local ya confirmada.
 */
async function invalidatePreferences(
  preferenceIds: string[],
  context: string
): Promise<void> {
  for (const preferenceId of preferenceIds) {
    try {
      await mercadoPagoService.cancelPreference(preferenceId);
    } catch (error) {
      console.warn(
        `[reservation-expiry] No se pudo invalidar la preferencia ${preferenceId} (${context}): ${errorMessage(
          error
        )}`
      );
    }
  }
}

/**
 * Evalúa una reserva: lectura sin lock de sus pagos activos, preflight de
 * MercadoPago fuera de la transacción, y transacción corta que revalida lo
 * local, verifica coherencia con el snapshot y escribe.
 *
 * La transacción NO hace I/O de red: sostiene los locks `PESSIMISTIC_WRITE`
 * solo lo que tardan un `findOne` de la reserva, un `find` de sus pagos y los
 * writes locales.
 */
async function processReservation(
  em: EntityManager,
  candidate: Reservation,
  now: Date
): Promise<ExpiryOutcome> {
  // Lectura inicial sin lock (SELECT simple, sin `lockMode`): es solo una
  // aproximación para alimentar el preflight. La decisión definitiva se toma
  // bajo lock y se contrasta con esta foto mediante el guard de coherencia.
  const preflightPayments = await em.transactional((readEm) =>
    readEm.find(
      Payment,
      {
        reservation: candidate.id,
        status: { $in: ACTIVE_PAYMENT_STATUSES },
      },
      { orderBy: { createdAt: 'DESC' } }
    )
  );
  const preflightSignature = paymentSetSignature(preflightPayments);

  // Toda la I/O de MercadoPago ocurre acá, sin locks tomados.
  const preflight = await preflightReservation(candidate, preflightPayments, now);

  if (preflight.kind === 'remote-error') {
    const hadPendingPayments = preflightPayments.some(
      (payment) => payment.status === PaymentStatus.PENDING
    );

    // Sin respuesta de MP no se puede descartar un cobro real: la reserva se
    // mantiene y el próximo tick reintenta. Si no había pagos pending no había
    // nada que consultar, así que se sigue el flujo puramente local.
    if (hadPendingPayments) {
      return {
        action: 'skipped',
        reason:
          preflight.phase === 'final-check' ? 'mp-final-check-error' : 'mp-error',
        paymentId: preflight.paymentId,
        message: preflight.message,
      };
    }
  }

  // Snapshot de MercadoPago que la transacción va a replicar sin I/O de red.
  // `null` cuando la decisión sale solo con datos locales (incluido el caso de
  // `remote-error` sin pagos pending, donde no había nada que consultar).
  const snapshot = preflight.kind === 'snapshot' ? preflight.snapshot : null;

  // Una transacción por reserva: mantiene el lock el menor tiempo posible y no
  // bloquea el flujo de pago de otras reservas.
  return em.transactional(async (txEm): Promise<ExpiryOutcome> => {
    // 1. Re-lock canónico: Reservation primero (con su cupón para poder
    //    liberarlo), igual que `reconcileAndTransition` y el polling.
    const locked = await txEm.findOne(
      Reservation,
      { id: candidate.id },
      {
        populate: ['userCoupon'],
        lockMode: LockMode.PESSIMISTIC_WRITE,
      }
    );

    if (!locked) return { action: 'skipped', reason: 'reservation-not-found' };

    // Reconciliación o expiración previa: ya no es 'pendiente_pago'.
    if (locked.status !== RESERVATION_STATUS.PENDING_PAYMENT) {
      return { action: 'skipped', reason: `status-${locked.status}` };
    }

    // El hold pudo haber cambiado mientras se esperaba el lock.
    if (
      !locked.paymentExpiresAt ||
      new Date(locked.paymentExpiresAt).getTime() > now.getTime()
    ) {
      return { action: 'skipped', reason: 'hold-valid' };
    }

    // 2. Segundo en el orden canónico de locks (Reservation → Payment). Se
    //    lockean TODOS los pagos activos, no uno arbitrario: con varios
    //    `Payment` por reintentos, elegir uno solo podía perder un cobro
    //    aprobado o dejar otra preferencia pagable.
    const activePayments = await txEm.find(
      Payment,
      {
        reservation: locked.id,
        status: { $in: ACTIVE_PAYMENT_STATUSES },
      },
      {
        orderBy: { createdAt: 'DESC' },
        lockMode: LockMode.PESSIMISTIC_WRITE,
      }
    );

    // Guard de coherencia: el snapshot del preflight se calculó con una lectura
    // sin lock. Si el conjunto de pagos activos cambió (Payment nuevo, o un
    // pending pasó a approved/in_process/cancelled), la decisión ya no
    // corresponde a esta foto y no se escribe nada: se posterga al próximo
    // tick. Es preferible un ciclo de espera extra antes que expirar/cancelar
    // con datos obsoletos. No se re-consulta MercadoPago con el lock tomado.
    if (paymentSetSignature(activePayments) !== preflightSignature) {
      return { action: 'skipped', reason: 'preflight-stale' };
    }

    const approvedLocal = activePayments.find(
      (payment) => payment.status === PaymentStatus.APPROVED
    );
    const inProcessLocal = activePayments.find(
      (payment) => payment.status === PaymentStatus.IN_PROCESS
    );
    const pendingPayments = activePayments.filter(
      (payment) => payment.status === PaymentStatus.PENDING
    );

    if (!snapshot) {
      if (approvedLocal) {
        // Cobro real ya registrado: la transición la aplica la primitiva de
        // reconciliación (idempotente). Nunca se expira una reserva cobrada.
        return {
          action: 'reconcile-approved',
          paymentId: approvedLocal.id,
          mpPayload: approvedLocal.rawPayload ?? {},
          duplicatePreferenceIds:
            pendingAndInProcessPreferenceIds(activePayments),
          source: 'local',
        };
      }

      if (inProcessLocal) {
        return {
          action: 'skipped',
          reason: 'in-process-awaiting',
          paymentId: inProcessLocal.id,
        };
      }

      if (pendingPayments.length === 0) {
        await expireReservation(txEm, locked);
        console.log(
          `[reservation-expiry] Reserva ${locked.id} expirada (hold vencido, sin pagos activos).`
        );
        return { action: 'expired', preferenceIds: [], cancelledPayments: 0 };
      }

      // Defensivo: el preflight no necesitaba red pero hay pagos pending
      // (imposible sin que el guard haya detectado el cambio). No se consulta
      // MP con el lock tomado.
      return { action: 'skipped', reason: 'preflight-stale' };
    }

    console.log(
      `[reservation-expiry] Reserva ${locked.id}: hold vencido (${new Date(
        locked.paymentExpiresAt
      ).toISOString()}); evaluando ${pendingPayments.length} pago(s) pending.`
    );

    const decision = decideFromSnapshot(snapshot, pendingPayments);
    if (decision.action !== 'expired') return decision;

    // Certeza: no hay cobro acreditado y el preflight confirmó las
    // preferencias vencidas. Se libera el slot sin ninguna llamada HTTP.
    locked.status = RESERVATION_STATUS.EXPIRED;
    for (const payment of pendingPayments) {
      const remoteStatus =
        snapshotStatusFor(snapshot, payment)?.status ?? 'unknown';
      payment.status = PaymentStatus.CANCELLED;
      payment.statusDetail = `Reservation expired (hold timeout; MP status: ${remoteStatus})`;
      payment.updatedAt = new Date();
    }
    await txEm.flush();

    // La reserva ya está expirada (no cuenta como activa en la verificación).
    if (locked.userCoupon) {
      await liberarSiVinculado(locked.id, locked.userCoupon?.id, txEm);
    }

    return decision;
  });
}

/** Evita solapamientos entre ticks del cron o entre el arranque y un tick. */
let isRunning = false;

/**
 * Marca como 'expirada' las reservas en 'pendiente_pago' cuyo hold venció,
 * liberando el slot.
 *
 * Decisión conservadora: el slot se libera solo con certeza de que el cobro no
 * va a ocurrir. Para reservas con `Payment` activo (pending/in_process/approved):
 * - `approved` local: el cobro es real; se reconcilia con
 *   `reconcileAndTransition` (fuera de la transacción) y NO se expira.
 * - `in_process` local: hay un cobro iniciado que todavía puede acreditarse; NO
 *   se expira ni se cancela. `paymentPendingExpiryJob` lo libera a las 2 horas
 *   si MercadoPago nunca lo resuelve.
 * - `pending`: se consulta MercadoPago para cada pago activo (más reciente
 *   primero, para no perder un cobro aprobado entre reintentos).
 *   - `approved` remoto: cobro real → se reconcilia; NO se expira.
 *   - `in_process`/`authorized` (o cualquier estado que no garantice que el
 *     pago no va a entrar): el pago puede acreditarse → NO se expira ni se
 *     cancela el `Payment`; el polling lo reconciliará al acreditarse.
 *   - `pending`/`rejected`/`cancelled`/sin candidato: todavía no hay cobro,
 *     pero antes de expirar se verifica que la preferencia en MP esté vencida
 *     (`expires: true` + `expiration_date_to`). Si no expiró, se espera.
 *   - error de consulta (red, credenciales, rate limit): NO se expira; se
 *     reintenta en el próximo tick para no liberar un slot ya cobrado.
 * - Check final: aun con la preferencia vencida se consulta MP una última vez
 *   para confirmar que no hay un pago aprobado. Solo si no lo hay se expira la
 *   reserva y se cancelan los `Payment` pending.
 *
 * Toda esa I/O de MercadoPago se resuelve en `preflightReservation`, FUERA de
 * la transacción y sin locks. La transacción posterior solo revalida estado
 * local, aplica el guard de coherencia (`preflight-stale`) y escribe, en el
 * orden canónico de locks (Reservation → Payment): si la reconciliación gana
 * el lock, el job reevalúa el estado y no toca la fila.
 *
 * `reconcileAndTransition` e `invalidatePreferences` corren después del commit,
 * cada una con su propia transacción, para no invertir el orden de locks ni
 * sostenerlos durante una llamada a MercadoPago.
 *
 * @returns cantidad de reservas efectivamente expiradas
 */
export async function expirePendingReservations(
  now: Date = new Date()
): Promise<number> {
  if (isRunning) {
    console.log('[reservation-expiry] Job already running, skipping');
    return 0;
  }

  isRunning = true;
  try {
    const em = orm.em.fork();

    const candidates = await em.find(
      Reservation,
      {
        status: RESERVATION_STATUS.PENDING_PAYMENT,
        paymentExpiresAt: { $lte: now },
      },
      // Cota de trabajo por tick: evita que un backlog grande alargue la
      // ejecución indefinidamente (mismo criterio que paymentPendingExpiryJob).
      { limit: 50 }
    );

    let expiredCount = 0;

    for (const candidate of candidates) {
      const outcome = await processReservation(em, candidate, now);

      if (outcome.action === 'skipped') {
        logSkippedReservation(candidate.id, outcome);
        continue;
      }

      if (outcome.action === 'expired') {
        expiredCount += 1;

        if (outcome.cancelledPayments > 0) {
          console.log(
            `[reservation-expiry] Reserva ${candidate.id}: sin cobro acreditado y preferencias vencidas en MercadoPago; expirada y ${outcome.cancelledPayments} Payment(s) cancelado(s). Slot liberado.`
          );
        }

        // Best-effort y fuera del lock: si falla la invalidación en MP, la
        // reserva y el pago local ya quedaron resueltos.
        await invalidatePreferences(
          outcome.preferenceIds,
          `reserva ${candidate.id} expirada`
        );
        continue;
      }

      // reconcile-approved: la decisión ya se tomó con el preflight. Acá se
      // aplica fuera de la transacción del job porque `reconcileAndTransition`
      // abre la suya y lockea Reservation → Payment, en ese orden. Llamarla
      // con el lock tomado invertiría el orden y podría producir un deadlock.
      if (outcome.source === 'local') {
        console.log(
          `[reservation-expiry] Reserva ${candidate.id}: Payment ${outcome.paymentId} APPROVED local con hold vencido; se reconcilia y NO se expira.`
        );
      } else {
        console.log(
          `[reservation-expiry] Reserva ${candidate.id}: MercadoPago informa APPROVED para Payment ${outcome.paymentId} (payment ${
            outcome.remotePaymentId ?? 'sin id'
          }); se reconcilia y NO se expira.`
        );
      }

      try {
        const result = await reconcileAndTransition(
          candidate.id,
          outcome.paymentId,
          'approved',
          outcome.mpPayload
        );

        if (result.success) {
          console.log(
            `[reservation-expiry] Reserva ${candidate.id}: cobro aprobado reconciliado con Payment ${
              outcome.paymentId
            }${result.conflict ? ` (conflicto: ${result.conflict})` : ''}.`
          );
        } else {
          console.warn(
            `[reservation-expiry] Reserva ${candidate.id}: cobro aprobado en MercadoPago pero no se pudo reconciliar Payment ${outcome.paymentId}: ${result.conflict}. Requiere revisión manual.`
          );
        }
      } catch (error) {
        // No corta el resto de los candidatos: la reserva sigue pendiente y el
        // próximo tick (o el polling) reintenta.
        console.error(
          `[reservation-expiry] Error al reconciliar Payment ${outcome.paymentId} (reserva ${candidate.id}): ${errorMessage(
            error
          )}`
        );
      }

      // La reserva ya está cobrada: invalidar otras preferencias pending evita
      // un segundo cobro por doble submit. Best-effort.
      await invalidatePreferences(
        outcome.duplicatePreferenceIds,
        `reserva ${candidate.id} con cobro aprobado`
      );
    }

    if (expiredCount > 0) {
      console.log(
        `[reservation-expiry] Expiradas ${expiredCount} reservas pendientes de pago.`
      );
    }

    return expiredCount;
  } finally {
    isRunning = false;
  }
}

/**
 * Inicializa el job de expiración de holds.
 * Se ejecuta cada 2 minutos y una vez al arrancar para limpiar holds vencidos
 * mientras el servidor estuvo caído.
 */
export function initReservationExpiryJob(): void {
  cron.schedule('*/2 * * * *', async () => {
    try {
      await expirePendingReservations();
    } catch (error) {
      console.error('[reservation-expiry] Error al expirar reservas:', error);
    }
  });

  console.log('⏰ [reservation-expiry] Programado para ejecutarse cada 2 minutos.');

  void expirePendingReservations().catch((error) => {
    console.error('[reservation-expiry] Error en la ejecución inicial:', error);
  });
}
