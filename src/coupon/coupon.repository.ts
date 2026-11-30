import orm from '../shared/db/orm.js';
import { EntityManager, LockMode, RequiredEntityData } from '@mikro-orm/core';
import { Coupon } from './coupon.entities.js';
import { startOfDateOnlyDay } from '../shared/utils/dateUtils.js';

export class CouponRepository {
  private em = orm.em;

  getEntityManager(): EntityManager {
    return this.em;
  }

  async findAll(em?: EntityManager) {
    const emToUse = em || this.em;
    return emToUse.find(Coupon, {});
  }

  async findOne(id: number, em?: EntityManager) {
    const emToUse = em || this.em;
    return emToUse.findOne(Coupon, { id });
  }

  async add(data: Partial<Coupon>, em?: EntityManager) {
    const emToUse = em || this.em;
    const coupon = emToUse.create(Coupon, data as RequiredEntityData<Coupon>);
    await emToUse.persistAndFlush(coupon);
    return coupon;
  }

  async remove(id: number, em?: EntityManager) {
    const emToUse = em || this.em;
    const coupon = await emToUse.findOneOrFail(Coupon, { id });
    await emToUse.removeAndFlush(coupon);
  }

  async update(id: number, data: Partial<Coupon>, em?: EntityManager) {
    const emToUse = em || this.em;
    const coupon = await emToUse.findOneOrFail(Coupon, { id });
    emToUse.assign(coupon, data);
    await emToUse.flush();
    return coupon;
  }

  // Criterio de vigencia: el cupón es válido durante todo el día de vencimiento
  // inclusive. `expiringDate` es un valor date-only persistido como el día
  // elegido a las 00:00Z, así que el umbral es la medianoche UTC del día local
  // actual (startOfDateOnlyDay), no la medianoche local. Mismo criterio que
  // validar().

  async findByWelcome(em?: EntityManager): Promise<Coupon | null> {
    const emToUse = em || this.em;
    return emToUse.findOne(Coupon, {
      isWelcome: true,
      isTemplate: true,
      status: 'activo',
      expiringDate: { $gte: startOfDateOnlyDay(new Date()) },
    });
  }

  /**
   * Busca el template de bienvenida activo SIN lock (para uso en el hook de registro).
   * Compatible con status 'activo' y 'active' (compatibilidad legacy).
   * Si encuentra múltiples candidatos, loguea warning (defensivo, no debería ocurrir
   * gracias al patrón singleton de Fase 1).
   */
  async findActiveWelcomeTemplate(em?: EntityManager): Promise<Coupon | null> {
    const emToUse = em || this.em;

    const candidates = await emToUse.find(
      Coupon,
      {
        isWelcome: true,
        isTemplate: true,
        status: { $in: ['activo', 'active'] },
        expiringDate: { $gte: startOfDateOnlyDay(new Date()) },
      },
      { lockMode: LockMode.NONE }
    );

    if (candidates.length > 1) {
      console.warn(
        `[findActiveWelcomeTemplate] WARNING: Se encontraron ${candidates.length} templates de bienvenida activos (IDs: ${candidates.map(c => c.id).join(', ')}). Debería haber solo uno (patrón singleton). Se usará el primero (ID: ${candidates[0].id}).`
      );
    }

    return candidates[0] ?? null;
  }

  /**
   * Busca el template de bienvenida activo con lock pesimista.
   * Garantiza atomicidad en la verificación del patrón singleton.
   * Debe usarse dentro de una transacción.
   * Usa el mismo criterio de vigencia que findByWelcome(): válido durante todo
   * el día de vencimiento inclusive.
   */
  async findActiveWelcomeTemplateLocked(em: EntityManager): Promise<Coupon | null> {
    return em.findOne(
      Coupon,
      {
        isWelcome: true,
        isTemplate: true,
        status: 'activo',
        expiringDate: { $gte: startOfDateOnlyDay(new Date()) },
      },
      {
        lockMode: LockMode.PESSIMISTIC_WRITE,
      }
    );
  }
}

export const couponRepository = new CouponRepository();
