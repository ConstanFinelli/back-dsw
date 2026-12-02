import { UserCoupon } from './user_coupon.entities.js';
import { User } from '../user/user.entities.js';
import { Coupon } from '../coupon/coupon.entities.js';
import orm from '../shared/db/orm.js';
import { EntityManager } from '@mikro-orm/core';

export class UserCouponRepository {
    private em = orm.em;

    getEntityManager(): EntityManager {
        return this.em;
    }

    /**
     * Obtiene todos los cupones asignados a usuarios
     */
    public async findAll(em?: EntityManager): Promise<UserCoupon[] | undefined> {
        const emToUse = em || this.em;
        const userCoupons = await emToUse.find(UserCoupon, {}, { populate: ['user', 'coupon'] });
        return userCoupons as UserCoupon[];
    }

    /**
     * Obtiene un cupón asignado específico por ID
     */
    public async findOne(id: number, em?: EntityManager): Promise<UserCoupon | null> {
        const emToUse = em || this.em;
        const userCoupon = await emToUse.findOne(UserCoupon, { id }, { populate: ['user', 'coupon'] });
        return (userCoupon ?? null) as UserCoupon | null;
    }

    /**
     * Obtiene todos los cupones de un usuario específico
     */
    public async findByUserId(userId: number, em?: EntityManager): Promise<UserCoupon[]> {
        const emToUse = em || this.em;
        const userCoupons = await emToUse.find(UserCoupon, { user: userId }, { populate: ['coupon'] });
        return userCoupons as UserCoupon[];
    }

    /**
     * Busca la asignación de un cupón concreto a un usuario concreto.
     * Sirve para impedir duplicados (mismo userId + couponId) antes del insert.
     */
    public async findByUserAndCoupon(userId: number, couponId: number, em?: EntityManager): Promise<UserCoupon | null> {
        const emToUse = em || this.em;
        const userCoupon = await emToUse.findOne(UserCoupon, { user: userId, coupon: couponId });
        return (userCoupon ?? null) as UserCoupon | null;
    }

    /**
     * Obtiene un usuario por ID sin lanzar excepción si no existe.
     */
    public async findUser(userId: number, em?: EntityManager): Promise<User | null> {
        const emToUse = em || this.em;
        const user = await emToUse.findOne(User, { id: userId });
        return (user ?? null) as User | null;
    }

    /**
     * Obtiene un cupón por ID sin lanzar excepción si no existe.
     */
    public async findCoupon(couponId: number, em?: EntityManager): Promise<Coupon | null> {
        const emToUse = em || this.em;
        const coupon = await emToUse.findOne(Coupon, { id: couponId });
        return (coupon ?? null) as Coupon | null;
    }

    /**
     * Verifica si un cupón pertenece a un usuario específico
     */
    public async belongsToUser(userCouponId: number, userId: number, em?: EntityManager): Promise<boolean> {
        const emToUse = em || this.em;
        const userCoupon = await emToUse.findOne(UserCoupon, { id: userCouponId, user: userId });
        return userCoupon !== null;
    }

    /**
     * Asigna un cupón a un usuario (admin crea la asignación)
     */
    public async assignCouponToUser(userId: number, couponId: number, em?: EntityManager): Promise<UserCoupon> {
        const emToUse = em || this.em;
        // Validar existencia de User y Coupon para devolver errores claros antes de violar FKs
        const user = await emToUse.findOne(User, { id: userId });
        if (!user) {
            throw new Error(`User ${userId} not found`);
        }
        const coupon = await emToUse.findOne(Coupon, { id: couponId });
        if (!coupon) {
            throw new Error(`Coupon ${couponId} not found`);
        }

        const userCoupon = emToUse.create(UserCoupon, {
            user: userId,
            coupon: couponId,
            status: 'active',
            discountAtAssignment: coupon.discount,
        });
        await emToUse.flush();
        return userCoupon as UserCoupon;
    }

    /**
     * Elimina una asignación de cupón
     */
    public async remove(id: number, em?: EntityManager): Promise<UserCoupon> {
        const emToUse = em || this.em;
        // Cargar con relaciones antes de borrar: el controller serializa el
        // cupón anidado en la respuesta, y tras remove() la entidad ya no
        // puede resolver sus relaciones de forma confiable.
        const userCoupon = await emToUse.findOneOrFail(UserCoupon, { id }, {
            populate: ['coupon', 'user'],
        });
        await emToUse.removeAndFlush(userCoupon);
        return userCoupon;
    }
}

export const userCouponRepository = new UserCouponRepository();
