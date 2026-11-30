import cron from 'node-cron';
import orm from '../shared/db/orm.js';
import { Coupon } from '../coupon/coupon.entities.js';
import { UserCoupon } from '../user_coupon/user_coupon.entities.js';
import { USER_COUPON_STATUS } from '../coupon/couponStateMachine.js';
import { startOfDateOnlyDay } from '../shared/utils/dateUtils.js';

/**
 * Marca como 'expirado' los cupones de bienvenida cuyo expiringDate haya vencido.
 * Un cupón es válido durante todo el día de vencimiento inclusive, por lo que
 * expira al día siguiente: el umbral es la medianoche UTC del día local actual
 * (startOfDateOnlyDay), coherente con los valores date-only persistidos a 00:00Z.
 * También expira las instancias activas de usuarios (UserCoupon) vinculadas a esos templates.
 * 
 * El job es idempotente: ejecutarlo múltiples veces no causa problemas, ya que
 * solo actualiza cupones que aún están en estado 'activo' y cuya fecha de vencimiento
 * ya pasó.
 * 
 * @returns cantidad de templates de cupones efectivamente expirados
 */
export async function expireWelcomeCoupons(now: Date = new Date()): Promise<number> {
  const em = orm.em.fork();

  // Buscar templates de cupones activos cuya fecha de expiración ya pasó.
  // Expira al día siguiente del vencimiento: `expiringDate < startOfDateOnlyDay(now)`.
  const expiredTemplates = await em.find(Coupon, {
    status: 'activo',
    expiringDate: { $lt: startOfDateOnlyDay(now) },
    isTemplate: true,
    isWelcome: true,
  });

  let expiredCount = 0;

  for (const template of expiredTemplates) {
    try {
      // Expirar todas las instancias activas de usuarios vinculadas a este template
      const activeUserCoupons = await em.find(UserCoupon, {
        coupon: template.id,
        status: USER_COUPON_STATUS.ACTIVE,
      });

      // Marcar cada UserCoupon como expirado
      for (const userCoupon of activeUserCoupons) {
        userCoupon.status = USER_COUPON_STATUS.EXPIRED;
      }

      // Marcar el template como expirado
      template.status = 'expirado';

      await em.flush();

      console.log(
        `[CouponExpiryJob] Template de cupón ${template.id} expirado (${activeUserCoupons.length} instancias de usuarios actualizadas).`
      );

      expiredCount += 1;
    } catch (error) {
      // Loggear el error pero continuar con el siguiente cupón
      console.error(
        `[CouponExpiryJob] Error al expirar template ${template.id}:`,
        error
      );
    }
  }

  if (expiredCount > 0) {
    console.log(`[CouponExpiryJob] Expirados ${expiredCount} templates de cupones de bienvenida.`);
  }

  return expiredCount;
}

/**
 * Inicializa el job de expiración de cupones de bienvenida.
 * Se ejecuta cada hora y una vez al arrancar para limpiar cupones vencidos
 * mientras el servidor estuvo caído.
 */
export function initCouponExpiryJob(): void {
  // Ejecutar cada hora
  cron.schedule('0 * * * *', async () => {
    try {
      await expireWelcomeCoupons();
    } catch (error) {
      // No se relanza: el cron debe seguir corriendo en la próxima ejecución
      console.error('[CouponExpiryJob] Error al expirar cupones de bienvenida:', error);
    }
  });

  console.log('⏰ [CouponExpiryJob] Programado para ejecutarse cada hora.');

  // Ejecutar una vez al arrancar para limpiar cupones vencidos mientras el servidor estuvo caído
  void expireWelcomeCoupons().catch((error) => {
    console.error('[CouponExpiryJob] Error en la ejecución inicial:', error);
  });
}
