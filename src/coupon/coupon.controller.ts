import { NextFunction, Request, Response } from "express";
import { CouponRepository } from "./coupon.repository.js";
import { Coupon } from "./coupon.entities.js";
import { checkSchema, Schema, validationResult } from "express-validator";
import { NotFoundError } from "@mikro-orm/core";
import { UserRepository } from "../user/user.repository.js";
import { couponService, WelcomeCouponConflictError } from "./coupon.service.js";
import { serializeCoupon, serializeUserCoupon } from "./coupon.serializer.js";
import { parseDateOnlyInput, startOfDateOnlyDay } from "../shared/utils/dateUtils.js";

const repository = new CouponRepository()
const userRepository = new UserRepository()

const STATUS_VALUES = ['expirado', 'activo', 'inactivo'];

/**
 * Valida que `expiringDate` (YYYY-MM-DD) sea hoy o una fecha futura, comparando
 * días calendario de negocio (Argentina) en UTC. Lanza el error de validación
 * de express-validator si la fecha ya pasó.
 */
function assertFutureExpiringDate(value: unknown): true {
    const expiringDateObj = parseDateOnlyInput(String(value));
    const todayStart = startOfDateOnlyDay(new Date());

    if (expiringDateObj < todayStart) {
        throw new Error('expiringDate must be future')
    }
    return true
}

export const CouponSchema:Schema = {
    discount: {
        notEmpty: true,
        errorMessage: 'Must specify a discount.',
        isFloat: {
            options: {min:0,max:100},
            errorMessage: 'discount must be a number between 0 and 100.'
        }
    },
    expiringDate: {
        notEmpty: true,
        errorMessage: 'Must specify an expiring date.',
        isDate: { errorMessage: 'expiringDate must be a valid date.' },
        custom: {
            options: (value) => assertFutureExpiringDate(value)
        }
    },
    status: {
        notEmpty: true,
        errorMessage: 'Must specify a status.',
        isIn: {
            options: [STATUS_VALUES],
            errorMessage: 'Status must be: ' + STATUS_VALUES
        }
    },
    isWelcome: {
        optional: true,
        isBoolean: { errorMessage: 'isWelcome must be a boolean' },
        toBoolean: true,
    }
}

// Schema de actualización: a diferencia del de alta, permite fechas pasadas
// cuando el cupón se marca explícitamente como 'expirado'.
export const CouponUpdateSchema: Schema = {
    discount: CouponSchema.discount,
    expiringDate: {
        notEmpty: true,
        errorMessage: 'Must specify an expiring date.',
        isDate: { errorMessage: 'expiringDate must be a valid date.' },
        custom: {
            options: (value, { req }) => {
                // Un cupón expirado conserva su fecha pasada: no exigir fecha futura.
                if (req.body?.status === 'expirado') {
                    return true
                }

                return assertFutureExpiringDate(value)
            }
        }
    },
    status: CouponSchema.status,
    isWelcome: CouponSchema.isWelcome,
}

const assignAllowedFields = ['discount', 'expiringDate', 'status', 'isWelcome', 'userId'];

const AssignCouponSchema: Schema = {
    discount: {
        notEmpty: true,
        errorMessage: 'Must specify a discount.',
        isFloat: {
            options: { min: 0, max: 100 },
            errorMessage: 'discount must be a number between 0 and 100.'
        },
        toFloat: true,
    },
    expiringDate: {
        notEmpty: true,
        errorMessage: 'Must specify an expiring date.',
        isDate: { errorMessage: 'expiringDate must be a valid date.' },
        custom: {
            options: (value) => assertFutureExpiringDate(value)
        }
    },
    status: {
        optional: true,
        isIn: {
            options: [STATUS_VALUES],
            errorMessage: 'Status must be: ' + STATUS_VALUES
        }
    },
    isWelcome: {
        optional: true,
        isBoolean: { errorMessage: 'isWelcome must be a boolean' },
        toBoolean: true,
    },
    userId: {
        notEmpty: true,
        errorMessage: 'Must specify a userId.',
        isInt: { options: { min: 1 }, errorMessage: 'userId must be a positive integer' },
        toInt: true,
    }
}

async function findAll(req:Request, res:Response){
    try{
        const coupons = await repository.findAll()
        res.status(200).send({data:coupons.map(serializeCoupon)})
    }
    catch(e){
        res.status(500).send({message: e instanceof Error ? e.message : String(e)})
    }
}

async function findOne(req:Request, res:Response){
    try{
        const coupon = await repository.findOne(Number.parseInt(req.params.id))
        res.status(200).send({data:serializeCoupon(coupon)})
    }catch(e){
        res.status(500).send({error: e instanceof Error ? e.message : String(e)})
    }
}

async function add(req:Request, res:Response){
    try{
        const isWelcome = req.body.sanitizedInput.isWelcome === true;
        const { expiringDate, ...rest } = req.body.sanitizedInput;
        const coupon = await couponService.create({
            ...rest,
            expiringDate: parseDateOnlyInput(expiringDate),
            isWelcome,
        })
        res.status(201).send({data:serializeCoupon(coupon)})
    }catch(e:any){
        if (e instanceof WelcomeCouponConflictError) {
            res.status(409).send({error: e.message})
            return
        }
        res.status(400).send({error: e instanceof Error ? e.message : String(e)})
    }
}

// Crea el cupón y lo asigna a un usuario en un solo paso atómico (solo admin).
// Dependency inversion: el controller resuelve el destinatario y lo inyecta.
async function assign(req:Request, res:Response): Promise<void> {
    try{
        const { userId, discount, expiringDate, status, isWelcome } = req.body.sanitizedInput;

        const user = await userRepository.findOne(userId);
        if (!user) {
            res.status(400).send({ error: `Usuario ${userId} no encontrado` });
            return;
        }

        const userCoupon = await couponService.assignWithCreate(user, {
            discount,
            expiringDate: parseDateOnlyInput(expiringDate),
            status: status ?? 'activo',
            isWelcome: isWelcome ?? false,
        });

        res.status(201).send({ data: serializeUserCoupon(userCoupon) });
    }catch(e:any){
        if (e instanceof WelcomeCouponConflictError) {
            res.status(409).send({error: e.message})
            return
        }
        if (e instanceof NotFoundError) {
            res.status(400).send({ error: `Usuario ${req.body.sanitizedInput?.userId} no encontrado` });
            return;
        }
        res.status(400).send({error: e instanceof Error ? e.message : String(e)})
    }
}

async function remove(req:Request, res:Response){
    try{
        const coupon = await repository.remove(Number.parseInt(req.params.id))
        res.status(200).send({ message: "Coupon deleted successfully", data: coupon })
    }catch(e:any){
        res.status(400).send({error: e instanceof Error ? e.message : String(e)})
    }
}

async function update(req:Request, res:Response){
    try{
        const sanitizedInput = { ...req.body.sanitizedInput };
        if (sanitizedInput.expiringDate !== undefined) {
            sanitizedInput.expiringDate = parseDateOnlyInput(sanitizedInput.expiringDate);
        }
        const coupon = await couponService.update(Number.parseInt(req.params.id), sanitizedInput)
        res.status(200).send({ data: serializeCoupon(coupon) })
    }catch(e:any){
        if (e instanceof WelcomeCouponConflictError) {
            res.status(409).send({error: e.message})
            return
        }
        res.status(400).send({error: e instanceof Error ? e.message : String(e)})
    }
}

async function getActiveWelcomeCoupon(req:Request, res:Response){
    try{
        const activeWelcome = await couponService.getActiveWelcomeTemplate()
        if (!activeWelcome) {
            res.status(404).send({ message: 'No existe un cupón de bienvenida activo' })
            return
        }
        res.status(200).send({ data: serializeCoupon(activeWelcome) })
    }catch(e:any){
        res.status(500).send({error: e instanceof Error ? e.message : String(e)})
    }
}

export { findAll, findOne, add, remove, update, assign, getActiveWelcomeCoupon }
export { AssignCouponSchema, assignAllowedFields }