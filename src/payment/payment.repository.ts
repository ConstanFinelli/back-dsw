import { RequiredEntityData } from '@mikro-orm/core';
import { Payment } from './payment.entities.js';
import orm from '../shared/db/orm.js';

export class PaymentRepository {
  public async add(data: RequiredEntityData<Payment>): Promise<Payment> {
    const em = orm.em.fork();
    const payment = em.create(Payment, data);
    await em.flush();
    return payment;
  }

  public async findOne(id: number): Promise<Payment> {
    const em = orm.em.fork();
    return await em.findOneOrFail(Payment, { id }, { populate: ['reservation'] });
  }

  public async findByReservation(reservationId: number): Promise<Payment[]> {
    const em = orm.em.fork();
    return await em.find(Payment, { reservation: reservationId }, { orderBy: { createdAt: 'asc' } });
  }
}

export const repository = new PaymentRepository();
