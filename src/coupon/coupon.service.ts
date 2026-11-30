import orm from '../shared/db/orm.js';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { Coupon } from './coupon.entities.js';
import { UserCoupon } from '../user_coupon/user_coupon.entities.js';
import { isValidTransition } from './couponStateMachine.js';
import { couponRepository } from './coupon.repository.js';
import { userCouponRepository } from '../user_coupon/user_coupon.repository.js';
import { User } from '../user/user.entities.js';
import { Reservation } from '../reservation/reservation.entities.js';
import { startOfDateOnlyDay } from '../shared/utils/dateUtils.js';

export class WelcomeCouponConflictError extends Error {
  constructor(
    public readonly existingCouponId: number,
    public readonly expiringDate: Date
  ) {
    super(
      `Ya existe un cupón de bienvenida activo (ID: ${existingCouponId}, vence: ${expiringDate.toISOString()})`
    );
    this.name = 'WelcomeCouponConflictError';
  }
}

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
   * Crea un nuevo cupón con validación de singleton para cupones de bienvenida.
   * Si isWelcome=true, verifica que no exista otro cupón de bienvenida activo.
   * Usa lock pesimista para garantizar atomicidad.
   */
  async create(
    data: {
      discount: number;
      expiringDate: Date;
      status?: string;
      isWelcome?: boolean;
    },
    em?: EntityManager
  ): Promise<Coupon> {
    const isWelcome = data.isWelcome ?? false;
    
    const run = async (txEm: EntityManager): Promise<Coupon> => {
      // Si es cupón de bienvenida, validar singleton con lock
      if (isWelcome) {
        const existingWelcome = await couponRepository.findActiveWelcomeTemplateLocked(txEm);
        if (existingWelcome) {
          throw new WelcomeCouponConflictError(
            existingWelcome.id!,
            existingWelcome.expiringDate
          );
        }
      }

      // Forzar isTemplate = isWelcome (solo los cupones de bienvenida son templates)
      const coupon = txEm.create(Coupon, {
        discount: data.discount,
        expiringDate: data.expiringDate,
        status: data.status ?? 'activo',
        isWelcome,
        isTemplate: isWelcome,
      });

      await txEm.persistAndFlush(coupon);
      return coupon;
    };

    return em ? run(em) : this.em.transactional(run);
  }

  /**
   * Actualiza un cupón existente.
   * Si isWelcome=true, valida el patrón singleton con lock pesimista, igual que create().
   */
  async update(
    id: number,
    data: Partial<Coupon>,
    em?: EntityManager
  ): Promise<Coupon> {
    const run = async (txEm: EntityManager): Promise<Coupon> => {
      const coupon = await txEm.findOneOrFail(
        Coupon,
        { id },
        { lockMode: LockMode.PESSIMISTIC_WRITE }
      );

      // Restricción: la fecha de expiración solo puede extenderse, nunca acortarse.
      // Se compara por día calendario en UTC (ignora hora y zona horaria): los
      // valores se persisten como timestamptz y la UI envía 'YYYY-MM-DD', que se
      // parsea a 00:00 UTC.
      if (data.expiringDate) {
        const dayOf = (value: Date | string): number => {
          const date = value instanceof Date ? value : new Date(value);
          return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
        };

        if (dayOf(data.expiringDate) < dayOf(coupon.expiringDate)) {
          throw new Error(
            'No se puede acortar la fecha de expiración. Solo se permite extender.'
          );
        }
      }

      // Si se marca como cupón de bienvenida, validar singleton con lock.
      // Se ignora el propio cupón (un template vigente puede seguir siéndolo).
      if (data.isWelcome === true) {
        const existingWelcome = await couponRepository.findActiveWelcomeTemplateLocked(txEm);
        if (existingWelcome && existingWelcome.id !== coupon.id) {
          throw new WelcomeCouponConflictError(
            existingWelcome.id!,
            existingWelcome.expiringDate
          );
        }
      }

      txEm.assign(coupon, data);
      await txEm.flush();
      return coupon;
    };

    return em ? run(em) : this.em.transactional(run);
  }

  /**
   * Crea el cupón Y su asignación al usuario en una transacción ATÓMICA.
   * Recibe la entidad User ya resuelta por el controller (no la consulta).
   * Si isWelcome=true, valida el patrón singleton con lock pesimista.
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
    const isWelcome = couponData.isWelcome ?? false;
    
    const run = async (txEm: EntityManager): Promise<UserCoupon> => {
      // Si es cupón de bienvenida, validar singleton con lock
      if (isWelcome) {
        const existingWelcome = await couponRepository.findActiveWelcomeTemplateLocked(txEm);
        if (existingWelcome) {
          throw new WelcomeCouponConflictError(
            existingWelcome.id!,
            existingWelcome.expiringDate
          );
        }
      }

      const coupon = txEm.create(Coupon, {
        discount: couponData.discount,
        expiringDate: couponData.expiringDate,
        status: couponData.status ?? 'activo',
        isWelcome,
        isTemplate: isWelcome, // Forzar isTemplate = isWelcome
      });

      const userCoupon = txEm.create(UserCoupon, {
        user,
        coupon,
        status: 'active',
        discountAtAssignment: coupon.discount,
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
   * Obtiene el template de bienvenida activo para el hook de registro.
   * Compatible con status 'activo' y 'active' (compatibilidad legacy).
   * Retorna null si no existe (no lanza error).
   */
  async getActiveWelcomeTemplate(em?: EntityManager): Promise<Coupon | null> {
    return couponRepository.findActiveWelcomeTemplate(em);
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

    // Verificar vigencia: el cupón es válido durante todo el día de vencimiento
    // inclusive. `expiringDate` es date-only persistido a las 00:00Z, así que el
    // umbral es la medianoche UTC del día local actual: solo está vencido si su
    // día calendario es anterior a hoy.
    if (new Date(coupon.expiringDate) < startOfDateOnlyDay(new Date())) {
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
