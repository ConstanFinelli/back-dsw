import {
  MercadoPagoConfig,
  MPBadRequestError,
  MPAuthenticationError,
  MPConnectionError,
  MPForbiddenError,
  MPNotFoundError,
  MPRateLimitError,
  MPServerError,
  MPValidationError,
  MercadoPagoError,
  Payment as MercadoPagoPaymentClient,
  Preference as MercadoPagoPreferenceClient,
} from 'mercadopago';
import { Reservation } from '../reservation/reservation.entities.js';
import { PaymentType } from './payment.entities.js';

/**
 * Integración con MercadoPago (Checkout Pro) mediante polling.
 *
 * Estrategia: cada preferencia usa `external_reference = reservation.id`, de
 * modo que los pagos se pueden reconciliar consultando la API de pagos por
 * esa referencia. La preferencia guardada en `Payment.preferenceId` permite
 * además recuperar el `external_reference` y el `init_point` de una compra
 * ya iniciada.
 *
 * Esta clase NO recibe notificaciones (webhook): la verdad se obtiene siempre
 * consultando la API de MercadoPago desde GET /api/payments/check/:id.
 */

/** Error de configuración local (falta el access token). */
export class MercadoPagoConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MercadoPagoConfigurationError';
  }
}

/** La reserva no tiene montos válidos para cobrar. */
export class InvalidPaymentAmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPaymentAmountError';
  }
}

export type MercadoPagoPreferenceResult = {
  preference_id: string;
  init_point: string;
  sandbox_init_point?: string;
};

export type MercadoPagoPaymentStatus = {
  status: string;
  status_detail?: string;
  payment_id?: string;
  date_approved?: string;
  date_created?: string;
  transaction_amount?: number;
  external_reference?: string;
  description?: string;
  raw: Record<string, unknown>;
};

export type PaymentStatusMatch = {
  amount?: number;
  type?: PaymentType;
};

type MercadoPagoPaymentRecord = NonNullable<
  Awaited<ReturnType<MercadoPagoPaymentClient['search']>>['results']
>[number];

const DEPOSIT_DESCRIPTION_PREFIX = 'Seña reserva';
const BALANCE_DESCRIPTION_PREFIX = 'Resto reserva';

/** Redondeo monetario a 2 decimales (evita 0.30000000000000004 en MP). */
export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Monto a cobrar según el tipo de pago.
 * La seña se toma del valor calculado al crear la reserva (porcentaje del
 * negocio) y el resto es la diferencia contra el total.
 */
export function resolvePaymentAmount(reservation: Reservation, type: PaymentType): number {
  const total = Number(reservation.totalAmount);
  const deposit = Number(reservation.depositAmount);

  if (!Number.isFinite(total) || total <= 0) {
    throw new InvalidPaymentAmountError('La reserva no tiene un monto total válido.');
  }
  if (!Number.isFinite(deposit) || deposit <= 0) {
    throw new InvalidPaymentAmountError('La reserva no tiene un monto de seña válido.');
  }

  const amount = type === PaymentType.DEPOSIT ? deposit : total - deposit;
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new InvalidPaymentAmountError(
      type === PaymentType.DEPOSIT
        ? 'El monto de la seña no es válido.'
        : 'La reserva no tiene un saldo pendiente válido.'
    );
  }

  return roundMoney(amount);
}

function buildItemDescription(reservation: Reservation, type: PaymentType): string {
  const pitchId = reservation.pitch?.id ?? '?';
  const businessName = reservation.pitch?.business?.businessName;
  const prefix = type === PaymentType.DEPOSIT ? DEPOSIT_DESCRIPTION_PREFIX : BALANCE_DESCRIPTION_PREFIX;
  const pitchLabel = businessName ? `${businessName} - cancha #${pitchId}` : `cancha #${pitchId}`;
  return `${prefix} ${pitchLabel}`;
}

function normalizePayment(record: MercadoPagoPaymentRecord): MercadoPagoPaymentStatus {
  return {
    status: record.status ?? 'pending',
    status_detail: record.status_detail,
    payment_id: record.id !== undefined && record.id !== null ? String(record.id) : undefined,
    date_approved: record.date_approved,
    date_created: record.date_created,
    transaction_amount:
      typeof record.transaction_amount === 'number' ? record.transaction_amount : undefined,
    external_reference: record.external_reference,
    description: record.description,
    raw: record as unknown as Record<string, unknown>,
  };
}

/**
 * Puntúa un pago contra el tipo/monto esperado.
 * La descripción (título del ítem de la preferencia) es el discriminador más
 * confiable entre seña y resto cuando ambos comparten external_reference.
 */
function scorePayment(payment: MercadoPagoPaymentStatus, match?: PaymentStatusMatch): number {
  let score = 0;

  if (match?.type) {
    const expectedPrefix =
      match.type === PaymentType.DEPOSIT ? 'seña' : 'resto';
    const description = (payment.description ?? '').toLowerCase();
    if (description.includes(expectedPrefix)) {
      score += 4;
    } else if (description) {
      score -= 1;
    }
  }

  if (match?.amount !== undefined && typeof payment.transaction_amount === 'number') {
    // Comparar en centavos para evitar errores de punto flotante con montos grandes
    // (ej: 26000 - 26000.01 da 0.0100000000002 y rompería la tolerancia).
    // Tolerancia inclusiva de ±1 centavo.
    const amountDiffCents = Math.abs(
      Math.round(payment.transaction_amount * 100) - Math.round(match.amount * 100)
    );
    if (amountDiffCents <= 1) {
      score += 4;
    } else {
      score -= 2;
    }
  }

  return score;
}

function latestFirst(a: MercadoPagoPaymentStatus, b: MercadoPagoPaymentStatus): number {
  const aDate = a.date_approved ?? a.date_created ?? '';
  const bDate = b.date_approved ?? b.date_created ?? '';
  return bDate.localeCompare(aDate);
}

/**
 * Elige el pago que corresponde a un `Payment` local.
 *
 * Con `match` (flujo normal) solo se aceptan pagos compatibles con el tipo y
 * monto esperados: es preferible devolver `null` (sigue pendiente) antes que
 * aprobar por error el pago de la otra etapa (seña vs. resto), ya que ambos
 * comparten `external_reference`.
 */
export function selectPaymentCandidate(
  payments: MercadoPagoPaymentStatus[],
  match?: PaymentStatusMatch
): MercadoPagoPaymentStatus | null {
  if (payments.length === 0) return null;

  if (!match) {
    const approved = payments.filter((payment) => payment.status === 'approved').sort(latestFirst);
    return approved[0] ?? [...payments].sort(latestFirst)[0] ?? null;
  }

  const scored = payments.filter((payment) => scorePayment(payment, match) > 0);

  if (scored.length > 0) {
    const approved = scored.filter((payment) => payment.status === 'approved').sort(latestFirst);
    return approved[0] ?? [...scored].sort(latestFirst)[0] ?? null;
  }

  // Sin datos suficientes para puntuar (descripción/monto ausentes) se acepta
  // únicamente el caso inequívoco: un solo pago y ninguna señal en contra.
  if (payments.length === 1 && scorePayment(payments[0], match) === 0) {
    return payments[0];
  }

  return null;
}

export class MercadoPagoService {
  private config?: MercadoPagoConfig;
  private preferenceClient?: MercadoPagoPreferenceClient;
  private paymentClient?: MercadoPagoPaymentClient;

  /**
   * Cliente perezoso: la app puede arrancar sin token (el resto de endpoints
   * sigue funcionando) y el error se reporta recién al usar pagos.
   */
  private getClients(): {
    preference: MercadoPagoPreferenceClient;
    payment: MercadoPagoPaymentClient;
  } {
    const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN?.trim();
    if (!accessToken) {
      throw new MercadoPagoConfigurationError(
        'MERCADOPAGO_ACCESS_TOKEN no está configurado. Definilo en backend/.env para operar con pagos.'
      );
    }

    if (!this.config) {
      this.config = new MercadoPagoConfig({
        accessToken,
        options: { timeout: 10_000, maxRetries: 1 },
      });
      this.preferenceClient = new MercadoPagoPreferenceClient(this.config);
      this.paymentClient = new MercadoPagoPaymentClient(this.config);
    }

    return { preference: this.preferenceClient!, payment: this.paymentClient! };
  }

  /**
   * Crea una preferencia de Checkout Pro para la seña o el resto.
   *
   * `back_urls` apunta al frontend (`FRONTEND_URL`, default localhost:5173)
   * para que MercadoPago devuelva al usuario a /payment/result. El polling
   * sigue siendo la fuente de verdad: la redirección solo mejora la UX y no
   * reemplaza la verificación por API.
   *
   * MercadoPago rechaza `auto_return` cuando las URLs no son HTTPS, por lo
   * que tanto `back_urls` como `auto_return` se envían solo si `FRONTEND_URL`
   * usa `https://`. En desarrollo (`http://localhost:5173`) se omiten y el
   * usuario vuelve manualmente; el polling sigue funcionando igual.
   */
  public async createPreference(
    reservation: Reservation,
    type: PaymentType
  ): Promise<MercadoPagoPreferenceResult> {
    if (!reservation.id) {
      throw new InvalidPaymentAmountError('La reserva no tiene identificador.');
    }

    const amount = resolvePaymentAmount(reservation, type);
    const description = buildItemDescription(reservation, type);
    const { preference } = this.getClients();
    const frontendUrl = process.env.FRONTEND_URL?.trim() || 'http://localhost:5173';
    const isSecureFrontend =
      frontendUrl.startsWith('https://') || frontendUrl.startsWith('http://localhost');
    const backUrl = `${frontendUrl.replace(/\/+$/, '')}/payment/result`;

    const body = {
      items: [
        {
          id: `${reservation.id}-${type}`,
          title: description,
          description,
          quantity: 1,
          currency_id: 'ARS',
          unit_price: amount,
        },
      ],
      // Referencia usada por el polling para reconciliar el pago.
      external_reference: String(reservation.id),
      metadata: {
        reservation_id: reservation.id,
        payment_type: type,
      },
      // Retorno automático al frontend; el polling sigue siendo la verdad.
      // MP rechaza `auto_return` con URLs HTTP, así que en desarrollo
      // (http://localhost:5173) ambos campos se omiten por completo.
      ...(isSecureFrontend
        ? {
            back_urls: {
              success: backUrl,
              failure: backUrl,
              pending: backUrl,
            },
          }
        : {}),
    };

    // TEMPORAL: diagnóstico de back_urls en Checkout Pro. Quitar tras validar.
    console.log('[mercadopago][DEBUG] createPreference body:', JSON.stringify(body, null, 2));
    console.log('[mercadopago][DEBUG] frontendUrl:', JSON.stringify(frontendUrl));
    console.log('[mercadopago][DEBUG] isSecureFrontend:', isSecureFrontend);
    console.log('[mercadopago][DEBUG] backUrl:', JSON.stringify(backUrl));
    console.log('[mercadopago][DEBUG] body.back_urls presente:', 'back_urls' in body);

    const response = await preference.create({ body });

    if (!response.id || !response.init_point) {
      throw new Error('MercadoPago no devolvió id/init_point al crear la preferencia.');
    }

    return {
      preference_id: response.id,
      init_point: response.init_point,
      sandbox_init_point: response.sandbox_init_point,
    };
  }

  /**
   * Recupera una preferencia existente (para reutilizar su `init_point`).
   * Devuelve `null` si la preferencia ya no existe en MercadoPago.
   */
  public async getPreference(preferenceId: string): Promise<MercadoPagoPreferenceResult | null> {
    const { preference } = this.getClients();

    try {
      const response = await preference.get({ preferenceId });
      if (!response.init_point) return null;
      return {
        preference_id: response.id ?? preferenceId,
        init_point: response.init_point,
        sandbox_init_point: response.sandbox_init_point,
      };
    } catch (error) {
      if (error instanceof MPNotFoundError) return null;
      throw error;
    }
  }

  /**
   * Invalida una preferencia para que deje de ser pagable.
   *
   * MercadoPago no expone un endpoint de "cancelar preferencia": la forma
   * soportada de deshabilitarla es actualizar `date_of_expiration` a una fecha
   * ya vencida (`PUT /checkout/preferences/{id}`). El body del PUT se envía con
   * los `items` existentes porque el SDK tipa ese campo como requerido.
   *
   * Es best-effort: nunca lanza. Si la preferencia ya no existe o MP rechaza
   * la actualización, se registra el motivo porque la cancelación de la reserva
   * no debe depender de esta llamada.
   */
  public async cancelPreference(preferenceId: string): Promise<void> {
    try {
      const { preference } = this.getClients();
      const current = await preference.get({ preferenceId });

      await preference.update({
        id: preferenceId,
        updatePreferenceRequest: {
          items: current.items ?? [],
          date_of_expiration: new Date(Date.now() - 60_000).toISOString(),
        },
      });

      console.log(
        `[mercadopago] Preferencia ${preferenceId} invalidada (date_of_expiration en el pasado).`
      );
    } catch (error) {
      if (error instanceof MPNotFoundError) {
        console.warn(
          `[mercadopago] Preferencia ${preferenceId} inexistente al invalidar; nada que hacer.`
        );
        return;
      }

      console.warn(
        `[mercadopago] No se pudo invalidar la preferencia ${preferenceId}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  /**
   * Consulta el estado de pago vinculado a una preferencia.
   *
   * `Checkout Pro` no expone "pagos de una preferencia"; se resuelve leyendo
   * la preferencia (valida que exista y aporta `external_reference`) y
   * buscando los pagos por esa referencia.
   */
  public async getPaymentStatus(
    preferenceId: string,
    match?: PaymentStatusMatch
  ): Promise<MercadoPagoPaymentStatus | null> {
    const { preference } = this.getClients();
    const preferenceResponse = await preference.get({ preferenceId });
    const externalReference = preferenceResponse.external_reference;

    if (!externalReference) return null;

    const payments = await this.searchByExternalReference(externalReference);
    return selectPaymentCandidate(payments, match);
  }

  /**
   * Busca pagos por `external_reference` (en este proyecto, el id de reserva).
   * Útil cuando no se conoce la preferencia o ésta no se guardó.
   */
  public async getPaymentByExternalReference(
    reservationId: number | string
  ): Promise<MercadoPagoPaymentStatus[]> {
    return this.searchByExternalReference(String(reservationId));
  }

  private async searchByExternalReference(
    externalReference: string
  ): Promise<MercadoPagoPaymentStatus[]> {
    const { payment } = this.getClients();

    const response = await payment.search({
      options: {
        external_reference: externalReference,
        sort: 'date_created',
        criteria: 'desc',
        limit: 30,
      },
    });

    return (response.results ?? []).map(normalizePayment);
  }
}

/**
 * Traduce errores SDK/validación a status HTTP de nuestra API.
 */
export function mercadoPagoErrorResponse(error: unknown): { status: number; message: string } {
  if (error instanceof MercadoPagoConfigurationError) {
    return { status: 503, message: error.message };
  }
  if (error instanceof InvalidPaymentAmountError) {
    return { status: 400, message: error.message };
  }
  if (error instanceof MPAuthenticationError || error instanceof MPForbiddenError) {
    return {
      status: 502,
      message: 'MercadoPago rechazó las credenciales configuradas (revisar MERCADOPAGO_ACCESS_TOKEN).',
    };
  }
  if (error instanceof MPNotFoundError) {
    return { status: 404, message: 'El recurso no existe en MercadoPago.' };
  }
  if (error instanceof MPRateLimitError) {
    return { status: 429, message: 'MercadoPago limitó las consultas. Reintentá en unos segundos.' };
  }
  if (error instanceof MPBadRequestError || error instanceof MPValidationError) {
    return { status: 400, message: `MercadoPago rechazó la solicitud: ${error.message}` };
  }
  if (error instanceof MPConnectionError || error instanceof MPServerError) {
    return { status: 502, message: 'No se pudo comunicar con MercadoPago. Reintentá más tarde.' };
  }
  if (error instanceof MercadoPagoError) {
    return { status: 502, message: `Error de MercadoPago: ${error.message}` };
  }
  return {
    status: 500,
    message: error instanceof Error ? error.message : String(error),
  };
}

export const mercadoPagoService = new MercadoPagoService();
