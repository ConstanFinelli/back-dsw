import orm from '../shared/db/orm.js';
import { EntityManager, RequiredEntityData } from '@mikro-orm/core';
import { Coupon } from './coupon.entities.js';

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

  // Helper de vigencia: fin del día (23:59:59.999) de la fecha dada.
  // Es el MISMO criterio que usa validar() (expiringDate >= endOfDay(now)).
  private endOfDay(date: Date): Date {
    const d = new Date(date);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  async findByWelcome(em?: EntityManager): Promise<Coupon | null> {
    const emToUse = em || this.em;
    return emToUse.findOne(Coupon, {
      isWelcome: true,
      isTemplate: true,
      status: 'activo',
      expiringDate: { $gte: this.endOfDay(new Date()) },
    });
  }
}

export const couponRepository = new CouponRepository();
