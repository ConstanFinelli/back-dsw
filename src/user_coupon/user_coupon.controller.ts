import { NextFunction, Request, Response, RequestHandler } from "express";
import { UserCouponRepository } from "./user_coupon.repository.js";
import { Roles } from '../constants/roles.js';
import { AuthenticatedRequest } from '../middlewares/auth.middleware.js';
import { couponService } from '../coupon/coupon.service.js';
import { startOfDateOnlyDay } from '../shared/utils/dateUtils.js';
import { serializeUserCoupon } from '../coupon/coupon.serializer.js';

const repository = new UserCouponRepository();

/**
 * Obtiene todos los cupones asignados (solo admin)
 */
const findAll: RequestHandler = async (req, res) => {
    try {
        const userCoupons = await repository.findAll();
        res.status(200).send({ data: (userCoupons ?? []).map(serializeUserCoupon) });
    } catch (e) {
        res.status(500).send({ message: e instanceof Error ? e.message : String(e) });
    }
}

/**
 * Obtiene un cupón asignado específico por ID
 * Validando que el cupón pertenezca al usuario que lo solicita
 */
const findOne: RequestHandler = async (req, res) => {
    try {
        const userCouponId = Number.parseInt(req.params.id);

        // 1. Existencia primero
        const userCoupon = await repository.findOne(userCouponId);
        if (!userCoupon) {
            res.status(404).json({ message: `UserCoupon ${userCouponId} not found` });
            return;
        }

        // 2. Identidad del token
        const user = (req as AuthenticatedRequest).user;
        if (!user) {
            res.status(401).json({ error: 'No autenticado' });
            return;
        }

        // 3. Propiedad después (ADMIN bypass)
        if (user.category !== Roles.ADMIN && !(await repository.belongsToUser(userCouponId, Number(user.id)))) {
            res.status(403).json({ error: 'No tienes permiso para ver este cupón' });
            return;
        }

        res.status(200).send({ data: serializeUserCoupon(userCoupon) });
    } catch (e: any) {
        res.status(500).send({ error: e?.message || 'Internal error' });
    }
}

/**
 * Obtiene todos los cupones de un usuario
 */
const findByUser: RequestHandler = async (req, res) => {
    try {
        const userId = Number.parseInt(req.params.userId);

        const user = (req as AuthenticatedRequest).user;
        if (!user) {
            res.status(401).json({ error: 'No autenticado' });
            return;
        }

        // Validar que solo el usuario pueda ver sus propios cupones o que sea admin
        if (user.category !== Roles.ADMIN && Number(user.id) !== userId) {
            res.status(403).json({ error: "No tienes permiso para ver estos cupones" });
            return;
        }

        const userCoupons = await repository.findByUserId(userId);
        // Siempre 200 devolviendo [] si no hay resultados
        res.status(200).send({ data: (userCoupons ?? []).map(serializeUserCoupon) });
    } catch (e: any) {
        res.status(500).send({ error: e?.message || 'Internal error' });
    }
}

/**
 * Asigna un cupón EXISTENTE a un usuario (solo admin).
 * Body: { userId: number, couponId: number }
 *
 * Validaciones:
 *  - userId/couponId presentes y numéricos (400)
 *  - usuario existente (404)
 *  - cupón existente (404)
 *  - cupón en estado 'activo' (400)
 *  - cupón no vencido (400)
 *  - sin asignación previa del mismo cupón al mismo usuario (409)
 */
const assignExisting: RequestHandler = async (req, res) => {
    try {
        const userId = Number(req.body?.userId);
        const couponId = Number(req.body?.couponId);

        if (
            !Number.isInteger(userId) || userId <= 0 ||
            !Number.isInteger(couponId) || couponId <= 0
        ) {
            res.status(400).json({ error: 'Debe indicar userId y couponId válidos' });
            return;
        }

        const user = await repository.findUser(userId);
        if (!user) {
            res.status(404).json({ error: `Usuario ${userId} no encontrado` });
            return;
        }

        const coupon = await repository.findCoupon(couponId);
        if (!coupon) {
            res.status(404).json({ error: `Cupón ${couponId} no encontrado` });
            return;
        }

        // Solo se asignan cupones en estado 'activo'. Mismo criterio que
        // couponService.validar() para el cupón subyacente.
        if (coupon.status !== 'activo') {
            res.status(400).json({
                error: `El cupón ${couponId} no está activo (estado: ${coupon.status})`
            });
            return;
        }

        // Vigencia: mismo criterio que couponService.validar(): el cupón es
        // válido durante todo el día de vencimiento inclusive. `expiringDate` es
        // date-only persistido a las 00:00Z, así que el umbral es la medianoche
        // UTC del día local actual: solo está vencido si su día calendario ya pasó.
        const expiringDate = new Date(coupon.expiringDate);

        if (Number.isNaN(expiringDate.getTime()) || expiringDate < startOfDateOnlyDay(new Date())) {
            res.status(400).json({ error: `El cupón ${couponId} está expirado` });
            return;
        }

        const existing = await repository.findByUserAndCoupon(userId, couponId);
        if (existing) {
            res.status(409).json({
                error: `El usuario ${userId} ya tiene asignado el cupón ${couponId}`
            });
            return;
        }

        const userCoupon = await couponService.asignar(userId, couponId);
        const populated = userCoupon.id
            ? await repository.findOne(userCoupon.id)
            : null;

        res.status(201).send({ data: serializeUserCoupon(populated ?? userCoupon) });
    } catch (e: any) {
        res.status(500).send({ error: e?.message || 'Internal error' });
    }
}

/**
 * Actualiza el estado de un cupón asignado (solo admin).
 * Delega en el state machine de CouponService.
 */
const updateStatus: RequestHandler = async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;

    try {
        await couponService.actualizarEstado(Number(id), status);
        res.json({ message: 'Estado actualizado' });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        if (message === 'Cupón no encontrado') {
            res.status(404).json({ error: message });
            return;
        }
        if (message.includes('reservas activas') || message.includes('Transición inválida')) {
            res.status(400).json({ error: message });
            return;
        }
        throw error;
    }
}

/**
 * Elimina una asignación de cupón (solo admin)
 */
const remove: RequestHandler = async (req, res) => {
    try {
        const id = Number.parseInt(req.params.id);

        // Cargar con `coupon`/`user` populados ANTES de borrar: tras el
        // `remove()` la entidad ya no resuelve sus relaciones, así que se
        // serializa una instantánea para la respuesta.
        const userCoupon = await repository.findOne(id);
        if (!userCoupon) {
            res.status(404).send({ message: `UserCoupon ${id} not found` });
            return;
        }
        const serialized = serializeUserCoupon(userCoupon);

        await repository.remove(id);
        res.status(200).send({ message: "Asignación eliminada exitosamente", data: serialized });
    return;
    } catch (e: any) {
        res.status(400).send({ error: e.message });
    }
}

/**
 * Middleware para sanitizar el input de actualización de estado
 */
const sanitizeStatusInput: RequestHandler = (req, res, next) => {
    req.body.sanitizedInput = {
        status: req.body.status
    };

    Object.keys(req.body.sanitizedInput).forEach((key) => {
        if (req.body.sanitizedInput[key] === undefined) {
            delete req.body.sanitizedInput[key];
        }
    });

    next();
}

export { 
    findAll, 
    findOne, 
    findByUser, 
    assignExisting,
    updateStatus, 
    remove, 
    sanitizeStatusInput 
};
