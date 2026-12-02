import nodemailer, { Transporter } from 'nodemailer';
import { BUSINESS_TZ } from '../config/env.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { toDateOnlyString } from '../shared/utils/dateUtils.js';
import type { User } from '../user/user.entities.js';
import type { Coupon } from '../coupon/coupon.entities.js';

/** Datos mínimos del pago aprobado que se muestran en la confirmación. */
export interface ReservationConfirmationPayment {
  /** Importe cobrado; puede llegar como string desde un DECIMAL del driver. */
  amount: number | string;
  paidAt?: Date | string | null;
}

class MailService {
  private transporter: Transporter | null = null;
  private isTestAccount = false;

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** Convierte un valor numérico de la BD (number | string | null) a number finito. */
  private toFiniteNumber(value: number | string | null | undefined): number | null {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /** Importe legible en formato es-AR, sin decimales innecesarios (20000.00 → "20.000"). */
  private formatMoney(value: number): string {
    const hasCents = Math.round(value * 100) % 100 !== 0;
    return value.toLocaleString('es-AR', {
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: 2,
    });
  }

  /** Normaliza decimales de la BD a un string legible (15.00 → "15"). */
  private formatDecimal(value: number): string {
    return String(value);
  }

  /**
   * Formatea una fecha date-only para los emails.
   *
   * `toDateOnlyString` devuelve `YYYY-MM-DD` (sin zona). Se construye el
   * mediodía UTC de ese día para evitar el corrimiento de un día al
   * renderizarlo en `BUSINESS_TZ`.
   */
  private formatDateOnly(
    value: Date | string,
    options: Intl.DateTimeFormatOptions = { dateStyle: 'long' }
  ): string {
    const dateStr = toDateOnlyString(value);
    const [year, month, day] = dateStr.split('-').map(Number);
    const noonUTC = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    return noonUTC.toLocaleDateString('es-AR', {
      timeZone: BUSINESS_TZ,
      ...options,
    });
  }

  private async getTransporter(): Promise<Transporter> {
    if (this.transporter) {
      return this.transporter;
    }

    const host = process.env.SMTP_HOST;
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;

    if (host && user && pass) {
      this.transporter = nodemailer.createTransport({
        host,
        port: Number(process.env.SMTP_PORT) || 465,
        secure: process.env.SMTP_SECURE === 'true' || Number(process.env.SMTP_PORT) === 465,
        auth: { user, pass },
      });
      console.log(`[MailService] Configurado con host SMTP: ${host}`);
    } else {
      console.warn('[MailService] Variables SMTP no configuradas en .env. Creando cuenta de prueba Ethereal...');
      const testAccount = await nodemailer.createTestAccount();
      this.isTestAccount = true;
      this.transporter = nodemailer.createTransport({
        host: 'smtp.ethereal.email',
        port: 587,
        secure: false,
        auth: {
          user: testAccount.user,
          pass: testAccount.pass,
        },
      });
      console.log(`[MailService] Cuenta de prueba Ethereal generada: ${testAccount.user}`);
    }

    return this.transporter;
  }

  public async sendReservationReminder(reservation: Reservation): Promise<{ messageId?: string; previewUrl?: string | false }> {
    const transporter = await this.getTransporter();

    const user = reservation.user;
    const pitch = reservation.pitch;
    const business = pitch.business;

    // Formatear fecha para el usuario
    const dateFormatted = this.formatDateOnly(reservation.ReservationDate, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    const subject = `⚽ Recordatorio: Tu reserva en ${business.businessName} es mañana`;
    const fromAddress = process.env.MAIL_FROM || `"Canchas App" <${process.env.SMTP_USER || 'no-reply@canchas.com'}>`;

    const htmlContent = `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;">
        <div style="background: linear-gradient(135deg, #1e3a8a, #3b82f6); padding: 24px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 24px;">¡Tu partido se acerca!</h1>
          <p style="margin: 8px 0 0 0; opacity: 0.9; font-size: 14px;">Te recordamos que tu reserva es dentro de 24 horas.</p>
        </div>

        <div style="padding: 24px;">
          <p style="font-size: 16px; color: #1e293b; margin-top: 0;">
            Hola <strong>${user.name} ${user.surname || ''}</strong>,
          </p>
          <p style="font-size: 14px; color: #475569; line-height: 1.5;">
            Todo está listo para tu partido. Te dejamos los detalles de tu reserva:
          </p>

          <div style="background-color: #f8fafc; border-left: 4px solid #3b82f6; padding: 16px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 6px 0; font-size: 15px; color: #1e293b;">
              🏟️ <strong>Complejo:</strong> ${business.businessName}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              📍 <strong>Dirección:</strong> ${business.address}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              ⚽ <strong>Cancha:</strong> N° ${pitch.id} (${pitch.size}, suelo de ${pitch.groundType}${pitch.roof ? ', techada' : ''})
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              📅 <strong>Fecha:</strong> ${dateFormatted}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              ⏰ <strong>Horario:</strong> ${reservation.ReservationTime} hs
            </p>
          </div>

          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 12px; margin-bottom: 20px;">
            <p style="margin: 0; font-size: 13px; color: #166534;">
              💡 <strong>Recomendación:</strong> Por favor presentate 10 minutos antes del turno con calzado adecuado para no perder minutos de juego.
            </p>
          </div>

          <p style="font-size: 13px; color: #64748b; margin-bottom: 0;">
            Si necesitás cancelar o reprogramar, por favor hacelo desde tu panel de usuario con la debida anticipación.
          </p>
        </div>

        <div style="background-color: #f1f5f9; padding: 16px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
          <p style="margin: 0;">Este es un mensaje automático de recordatorio.</p>
        </div>
      </div>
    `;

    const textContent = `
¡Hola ${user.name}!
Te recordamos que tu reserva en ${business.businessName} es dentro de 24 horas:

- Lugar: ${business.businessName}
- Dirección: ${business.address}
- Cancha: N° ${pitch.id} (${pitch.size}, ${pitch.groundType})
- Fecha: ${dateFormatted}
- Horario: ${reservation.ReservationTime} hs

Por favor presentate 10 minutos antes.
    `.trim();

    const info = await transporter.sendMail({
      from: fromAddress,
      to: user.email,
      subject,
      text: textContent,
      html: htmlContent,
    });

    let previewUrl: string | false = false;
    if (this.isTestAccount) {
      previewUrl = nodemailer.getTestMessageUrl(info);
      console.log(`[MailService] 🔗 Previsualización del correo (Ethereal): ${previewUrl}`);
    }

    return { messageId: info.messageId, previewUrl };
  }

  public async sendWelcomeEmail(user: User, coupon: Coupon): Promise<{ messageId?: string; previewUrl?: string | false }> {
    const transporter = await this.getTransporter();

    // Formatear fecha para el usuario (mismo criterio que el recordatorio)
    const dateFormatted = this.formatDateOnly(coupon.expiringDate);

    // El descuento es decimal en BD (ej. 15.00): normalizar para mostrar "15" y no "15.00"
    const discountNumber = Number(coupon.discount);
    const discountFormatted = Number.isFinite(discountNumber) ? String(discountNumber) : String(coupon.discount);

    const fullName = this.escapeHtml(`${user.name} ${user.surname || ''}`.trim());

    const subject = '🎁 ¡Bienvenido! Tenés un cupón de bienvenida esperándote';
    const fromAddress = process.env.MAIL_FROM || `"Canchas App" <${process.env.SMTP_USER || 'no-reply@canchas.com'}>`;

    const htmlContent = `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;">
        <div style="background: linear-gradient(135deg, #1e3a8a, #3b82f6); padding: 24px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 24px;">¡Bienvenido a Canchas App!</h1>
          <p style="margin: 8px 0 0 0; opacity: 0.9; font-size: 14px;">Tu cuenta ha sido creada exitosamente</p>
        </div>

        <div style="padding: 24px;">
          <p style="font-size: 16px; color: #1e293b; margin-top: 0;">
            Hola <strong>${fullName}</strong>,
          </p>
          <p style="font-size: 14px; color: #475569; line-height: 1.5;">
            Gracias por registrarte. Te damos la bienvenida con un regalo especial:
          </p>

          <div style="background-color: #f8fafc; border-left: 4px solid #3b82f6; padding: 16px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 6px 0; font-size: 15px; color: #1e293b;">
              🎁 <strong>Regalo:</strong> Cupón de bienvenida
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              💰 <strong>Descuento:</strong> ${discountFormatted}% en tu próxima reserva
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              📅 <strong>Válido hasta:</strong> ${dateFormatted}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              💡 <strong>Cómo usarlo:</strong> Seleccioná el cupón al crear una reserva desde tu panel de usuario
            </p>
          </div>

          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 12px; margin-bottom: 20px;">
            <p style="margin: 0; font-size: 13px; color: #166534;">
              💡 <strong>Recomendación:</strong> El cupón se aplicará automáticamente al seleccionarlo. Podés ver todos tus cupones disponibles en tu perfil.
            </p>
          </div>

          <p style="font-size: 14px; color: #334155; line-height: 1.5; margin-bottom: 0;">
            Ya podés empezar a reservar canchas. ¡Disfrutá tu experiencia!
          </p>
        </div>

        <div style="background-color: #f1f5f9; padding: 16px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
          <p style="margin: 0;">Este es un mensaje automático de bienvenida.</p>
        </div>
      </div>
    `;

    const textContent = `
¡Bienvenido a Canchas App!

Hola ${`${user.name} ${user.surname || ''}`.trim()},

Gracias por registrarte. Te damos la bienvenida con un regalo especial:

- Regalo: Cupón de bienvenida
- Descuento: ${discountFormatted}% en tu próxima reserva
- Válido hasta: ${dateFormatted}
- Cómo usarlo: Seleccioná el cupón al crear una reserva desde tu panel de usuario

Recomendación: El cupón se aplicará automáticamente al seleccionarlo. Podés ver todos tus cupones disponibles en tu perfil.

Ya podés empezar a reservar canchas. ¡Disfrutá tu experiencia!

Este es un mensaje automático de bienvenida.
    `.trim();

    const info = await transporter.sendMail({
      from: fromAddress,
      to: user.email,
      subject,
      text: textContent,
      html: htmlContent,
    });

    let previewUrl: string | false = false;
    if (this.isTestAccount) {
      previewUrl = nodemailer.getTestMessageUrl(info);
      console.log(`[MailService] 🔗 Previsualización del correo (Ethereal): ${previewUrl}`);
    }

    console.log(`[MailService] ✉️ Email de bienvenida enviado a ${user.email}`);
    return { messageId: info.messageId, previewUrl };
  }

  /**
   * Envía la confirmación de reserva cuando la seña fue aprobada.
   *
   * `reservation` debe venir populada con
   * `['user', 'pitch.business', 'userCoupon.coupon']`. El `payment` aporta el
   * importe efectivamente cobrado (fallback: `reservation.depositAmount`).
   */
  public async sendReservationConfirmation(
    reservation: Reservation,
    payment: ReservationConfirmationPayment
  ): Promise<{ messageId?: string; previewUrl?: string | false }> {
    const transporter = await this.getTransporter();

    const user = reservation.user;
    const pitch = reservation.pitch;
    const business = pitch.business;
    const localityName = business.locality?.name;

    // Formatear fecha en español (mismo criterio que recordatorio/bienvenida).
    const dateFormatted = this.formatDateOnly(reservation.ReservationDate);

    // Montos: la seña pagada es el importe cobrado; el restante sale del total.
    const totalAmount =
      this.toFiniteNumber(reservation.totalAmount) ??
      this.toFiniteNumber(reservation.originalAmount) ??
      0;
    const paidAmount =
      this.toFiniteNumber(payment.amount) ??
      this.toFiniteNumber(reservation.depositAmount) ??
      0;
    const remainingAmount = Math.round((totalAmount - paidAmount) * 100) / 100;
    const totalFormatted = this.formatMoney(totalAmount);
    const paidFormatted = this.formatMoney(paidAmount);
    const remainingFormatted = this.formatMoney(remainingAmount);

    // El descuento aplicado vive en la reserva (y, por las dudas, en el cupón).
    const discountNumber =
      this.toFiniteNumber(reservation.discountPercent) ??
      this.toFiniteNumber(reservation.userCoupon?.coupon?.discount);
    const hasDiscount = discountNumber !== null && discountNumber > 0;
    const discountFormatted = hasDiscount ? this.formatDecimal(discountNumber) : '';

    const fullName = this.escapeHtml(`${user.name} ${user.surname || ''}`.trim());
    const fullNamePlain = `${user.name} ${user.surname || ''}`.trim();
    const businessName = this.escapeHtml(business.businessName);
    const address = this.escapeHtml(business.address);
    const locality = localityName ? this.escapeHtml(localityName) : '';
    const addressLine = locality ? `${address}, ${locality}` : address;
    const pitchLabel = `${this.escapeHtml(pitch.size)} (${this.escapeHtml(pitch.groundType)}${pitch.roof ? ', techada' : ''})`;
    const time = this.escapeHtml(reservation.ReservationTime);

    const subject = `⚽ Reserva confirmada - ${dateFormatted} a las ${reservation.ReservationTime} hs`;
    const fromAddress = process.env.MAIL_FROM || `"Canchas App" <${process.env.SMTP_USER || 'no-reply@canchas.com'}>`;

    const htmlContent = `
      <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;">
        <div style="background: linear-gradient(135deg, #1e3a8a, #3b82f6); padding: 24px; text-align: center; color: #ffffff;">
          <h1 style="margin: 0; font-size: 24px;">¡Reserva confirmada!</h1>
          <p style="margin: 8px 0 0 0; opacity: 0.9; font-size: 14px;">Tu pago fue procesado exitosamente</p>
        </div>

        <div style="padding: 24px;">
          <p style="font-size: 16px; color: #1e293b; margin-top: 0;">
            Hola <strong>${fullName}</strong>,
          </p>
          <p style="font-size: 14px; color: #475569; line-height: 1.5;">
            Tu reserva ha sido confirmada. Te dejamos los detalles:
          </p>

          <div style="background-color: #f8fafc; border-left: 4px solid #3b82f6; padding: 16px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 6px 0; font-size: 15px; color: #1e293b;">
              🏟️ <strong>Complejo:</strong> ${businessName}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              📍 <strong>Dirección:</strong> ${addressLine}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              ⚽ <strong>Cancha:</strong> ${pitchLabel}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              📅 <strong>Fecha:</strong> ${dateFormatted}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              ⏰ <strong>Horario:</strong> ${time} hs
            </p>
          </div>

          <div style="background-color: #f8fafc; border-left: 4px solid #10b981; padding: 16px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 6px 0; font-size: 15px; color: #1e293b;">
              💰 <strong>Total:</strong> $${totalFormatted}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              ✅ <strong>Seña pagada:</strong> $${paidFormatted}
            </p>
            <p style="margin: 6px 0; font-size: 14px; color: #334155;">
              💳 <strong>Restante:</strong> $${remainingFormatted}
            </p>
            ${hasDiscount ? `<p style="margin: 6px 0; font-size: 14px; color: #334155;">
              🎫 <strong>Descuento aplicado:</strong> ${discountFormatted}%
            </p>` : ''}
          </div>

          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 12px; margin-bottom: 20px;">
            <p style="margin: 0; font-size: 13px; color: #166534;">
              💡 <strong>Recomendación:</strong> Por favor presentate 10 minutos antes del turno con calzado adecuado para no perder minutos de juego.
            </p>
          </div>

          <p style="font-size: 14px; color: #334155; line-height: 1.5;">
            ¡Disfrutá tu partido!
          </p>
        </div>

        <div style="background-color: #f1f5f9; padding: 16px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
          <p style="margin: 0;">Este es un mensaje automático de confirmación.</p>
        </div>
      </div>
    `;

    const textContent = `
¡Reserva confirmada!

Hola ${fullNamePlain},

Tu pago fue procesado exitosamente. Te dejamos los detalles de tu reserva:

- Complejo: ${business.businessName}
- Dirección: ${business.address}${localityName ? `, ${localityName}` : ''}
- Cancha: ${pitch.size} (${pitch.groundType}${pitch.roof ? ', techada' : ''})
- Fecha: ${dateFormatted}
- Horario: ${reservation.ReservationTime} hs

- Total: $${totalFormatted}
- Seña pagada: $${paidFormatted}
- Restante: $${remainingFormatted}
${hasDiscount ? `- Descuento aplicado: ${discountFormatted}%\n` : ''}
Recomendación: Por favor presentate 10 minutos antes del turno con calzado adecuado para no perder minutos de juego.

¡Disfrutá tu partido!

Este es un mensaje automático de confirmación.
    `.trim();

    const info = await transporter.sendMail({
      from: fromAddress,
      to: user.email,
      subject,
      text: textContent,
      html: htmlContent,
    });

    let previewUrl: string | false = false;
    if (this.isTestAccount) {
      previewUrl = nodemailer.getTestMessageUrl(info);
      console.log(`[MailService] 🔗 Previsualización del correo (Ethereal): ${previewUrl}`);
    }

    console.log(`[MailService] ✉️ Email de confirmación de reserva enviado a ${user.email}`);
    return { messageId: info.messageId, previewUrl };
  }
}

export const mailService = new MailService();
