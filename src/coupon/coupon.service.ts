import orm from '../shared/db/orm.js';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { Coupon } from './coupon.entities.js';
import { UserCoupon } from '../user_coupon/user_coupon.entities.js';
import { isValidTransition } from './couponStateMachine.js';
import { couponRepository } from './coupon.repository.js';
import { userCouponRepository } from '../user_coupon/user_coupon.repository.js';
import { User } from '../user/user.entities.js';
import { Reservation } from '../reservation/reservation.entities.js';

export class CouponService {
  private em = orm.em;

  getEntityManager(): EntityManager {
    return this.em;
  }

  /**
   * Asigna un cupón EXISTENTE a un usuario: crea SOLO el UserCoupon (status='active').
   * No crea ni copia el Coupon. Es la vía del hook de bienvenida (plantilla compartida).
   */
  async asignar(userId: number, couponId: number, em?: EntityManager): Promise<UserCoupon> {
    return userCouponRepository.assignCouponToUser(userId, couponId, em);
  }

  /**
   * Crea el cupón Y su asignación al usuario en una transacción ATÓMICA.
   * Recibe la entidad User ya resuelta por el controller (no la consulta).
   */
  async assignWithCreate(
    user: User,
    couponData: {
      discount: number;
      expiringDate: Date;
      status?: string;
      isWelcome?: boolean;
    },
    em?: EntityManager
  ): Promise<UserCoupon> {
    const run = async (txEm: EntityManager): Promise<UserCoupon> => {
      const coupon = txEm.create(Coupon, {
        discount: couponData.discount,
        expiringDate: couponData.expiringDate,
        status: couponData.status ?? 'activo',
        isWelcome: couponData.isWelcome ?? false,
        isTemplate: false,
      });

      const userCoupon = txEm.create(UserCoupon, {
        user,
        coupon,
        status: 'active',
      });

      await txEm.flush();

      return txEm.findOneOrFail(UserCoupon, userCoupon.id!, {
        populate: ['coupon', 'user'],
      });
    };

    return em ? run(em) : this.em.transactional(run);
  }

  /**
   * Devuelve la fila plantilla de bienvenida (isWelcome + isTemplate) vigente y activa, o null.
   * Lo usa user.controller.register(); NO asigna nada.
   */
  async findWelcomeTemplate(em?: EntityManager): Promise<Coupon | null> {
    return couponRepository.findByWelcome(em);
  }

  /**
   * Valida que un cupón sea aplicable por un usuario.
   */
  async validar(
    userCouponId: number,
    userId: number,
    em?: EntityManager
  ): Promise<{ valido: boolean; motivo?: string; userCoupon?: UserCoupon }> {
    const emToUse = em || this.em;

    const userCoupon = await emToUse.findOne(
      UserCoupon,
      { id: userCouponId },
      { populate: ['coupon', 'user'] }
    );

    if (!userCoupon) {
      return { valido: false, motivo: 'Cupón no encontrado' };
    }

    // Verificar pertenencia
    const couponUserId = typeof userCoupon.user === 'object' && userCoupon.user !== null
      ? (userCoupon.user as any).id
      : userCoupon.user;
    if (Number(couponUserId) !== Number(userId)) {
      return { valido: false, motivo: 'El cupón no pertenece a este usuario' };
    }

    // Verificar estado
    if (userCoupon.status !== 'active') {
      return { valido: false, motivo: `Cupón no está activo (estado: ${userCoupon.status})` };
    }

    // Verificar cupón subyacente activo
    const coupon = userCoupon.coupon;
    if (!coupon || coupon.status !== 'activo') {
      return { valido: false, motivo: 'El cupón subyacente no está activo' };
    }

    // Verificar vigencia: expiringDate >= endOfDay(now)
    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);
    if (new Date(coupon.expiringDate) < endOfToday) {
      return { valido: false, motivo: 'Cupón expirado' };
    }

    return { valido: true, userCoupon };
  }

  /**
   * Consume el cupón de forma ATÓMICA (nativeUpdate condicional WHERE status='active').
   */
  async consumir(
    userCouponId: number,
    userId: number,
    em?: EntityManager
  ): Promise<{ exito: boolean; motivo?: string; userCoupon?: UserCoupon }> {
    const emToUse = em || this.em;

    const filas = await emToUse.nativeUpdate(
      UserCoupon,
      { id: userCouponId, user: userId, status: 'active' },
      { status: 'used', usedAt: new Date() }
    );

    if (filas === 0) {
      return { exito: false, motivo: 'Cupón no disponible o ya usado' };
    }

    const userCoupon = await emToUse.findOne(
      UserCoupon,
      userCouponId,
      { populate: ['coupon', 'user'], refresh: true }
    );
    return { exito: true, userCoupon: userCoupon ?? undefined };
  }

  /**
   * Libera el cupón: revierte consumo de forma ATÓMICA (nativeUpdate WHERE status='used').
   * NO conoce reservas: la verificación de vínculo es responsabilidad del caller.
   */
  async liberar(
    userCouponId: number,
    em?: EntityManager
  ): Promise<{ exito: boolean; motivo?: string }> {
    const emToUse = em || this.em;

    const filas = await emToUse.nativeUpdate(
      UserCoupon,
      { id: userCouponId, status: 'used' },
      { status: 'active', usedAt: null }
    );

    if (filas === 0) {
      return { exito: false, motivo: 'Cupón no está en estado used' };
    }

    return { exito: true };
  }

  /**
   * Cambia el estado de un UserCoupon con validación atómica.
   * Lanza error si se intenta activar un cupón con reservas activas.
   */
  async actualizarEstado(
    userCouponId: number,
    status: string,
    em?: EntityManager
  ): Promise<void> {
    const emToUse = em || this.em;

    await emToUse.transactional(async (txEm) => {
      const userCoupon = await txEm.findOne(
        UserCoupon,
        { id: userCouponId },
        { lockMode: LockMode.PESSIMISTIC_WRITE }
      );

      if (!userCoupon) {
        throw new Error('Cupón no encontrado');
      }

      if (!isValidTransition(userCoupon.status!, status)) {
        throw new Error(`Transición inválida: ${userCoupon.status} → ${status}`);
      }

      // Validar reservas activas solo para used → active
      if (userCoupon.status === 'used' && status === 'active') {
        const count = await txEm.count(Reservation, {
          userCoupon: userCouponId,
          status: { $in: ['pendiente_pago', 'confirmada', 'listo_pagar', 'en curso'] },
        });

        if (count > 0) {
          throw new Error('No se puede activar: el cupón tiene reservas activas');
        }
      }

      await txEm.nativeUpdate(UserCoupon, { id: userCouponId }, { status });
    });
  }

  /**
   * Lista cupones activos de un usuario.
   */
  async listarPorUsuario(userId: number, em?: EntityManager): Promise<UserCoupon[]> {
    const emToUse = em || this.em;
    return emToUse.find(
      UserCoupon,
      { user: userId, status: 'active' },
      { populate: ['coupon'] }
    );
  }
}

export const couponService = new CouponService();
