import { NextFunction, Request, response, Response } from "express";
import { UniqueConstraintViolationException } from "@mikro-orm/core";
import { UserRepository } from "./user.repository.js";
import bcrypt from "bcryptjs";
import { User } from "./user.entities.js";
import { CategoryRepository } from "../category/category.repository.js";
import { Business } from "../business/business.entities.js";
import { orm } from "../shared/db/orm.js"
import { Category } from "../category/category.entities.js";
import { Schema } from "express-validator";
import { normalizeEmail } from "../shared/utils/emailNormalizer.js";
import { couponService } from "../coupon/coupon.service.js";
import { mailService } from "../services/mailService.js";
import type { Coupon } from "../coupon/coupon.entities.js";
import { AuthenticatedRequest } from "../middlewares/auth.middleware.js";
import { Roles } from "../constants/roles.js";

const userRepository = new UserRepository();
const categoryRepository = new CategoryRepository();

const em = orm.em.fork()

/**
 * Detecta la violación del constraint UNIQUE de `user.email` (SQLSTATE 23505).
 * Cubre la carrera entre el chequeo `findByEmail()` y el INSERT: si dos
 * requests concurrentes pasan la validación, solo una escritura prospera.
 */
function isDuplicateEmailError(e: unknown): boolean {
    if (!(e instanceof UniqueConstraintViolationException)) return false;
    const err = e as UniqueConstraintViolationException & { constraint?: string; detail?: string };
    if (err.constraint) return err.constraint === 'user_email_unique';
    return /user_email_unique/i.test(err.detail ?? err.message ?? '');
}

/**
 * Respuesta pública de un usuario: datos personales y categoría, sin password.
 */
function serializeUser(user: User) {
    return {
        id: user.id,
        name: user.name,
        surname: user.surname,
        email: user.email,
        phoneNumber: user.phoneNumber,
        category: user.category ? {
            id: user.category.id,
            description: user.category.description,
            usertype: user.category.usertype,
        } : undefined,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
    };
}

export const UserSchema:Schema = {
    name:{
        isString:true,
        notEmpty:true,
        errorMessage:'Name is required and must be a non-empty string'
    },
    surname:{
        isString:true,
        notEmpty:true,
        errorMessage:'Surname is required and must be a non-empty string'
    },
    email:{
        isEmail:true,
        notEmpty:true,
        customSanitizer:{
            options: (value: string) => normalizeEmail(value)
        },
        errorMessage:'An email is required and must be valid',
        custom:   {
            options: async (value:string) => {
                const user = await userRepository.findByEmail(value);
                if(user){
                    throw new Error('Email already in use');
                }
                return true;
            }
        }
    },
    password:{
        isString:true,
        notEmpty:true,
        isLength:{
            options:{min:6},
            errorMessage:'Password must be at least 6 characters long'
        },
        errorMessage:'Password is required and must be a string'
    },
    category:{
        notEmpty:{errorMessage:'Category is required'},
        custom:{
            options: (value:number|string) => {
                if(typeof value !== 'number' && typeof value !== 'string'){
                    throw new Error('Category must be a number or string');
                }
                return true;
            }
        }
    },
    categoryId: {
        optional: true,
        isInt: {
            options: { min: 1 },
            errorMessage: 'CategoryId must be a positive integer'
        }
    },
    phoneNumber: {
    optional: true,
    isString: {
        errorMessage: 'Phone number must be a string'
    },
    }
};
export const UserRegisterSchema: Schema = {
    name: UserSchema.name,
    surname: UserSchema.surname,
    email: UserSchema.email,
    password: UserSchema.password,
    phoneNumber: UserSchema.phoneNumber,
};
export const UserUpdateSchema: Schema = {
    name: { optional: true, isString: true, notEmpty: true, errorMessage: 'Name must be a non-empty string' },
    surname: { optional: true, isString: true, notEmpty: true, errorMessage: 'Surname must be a non-empty string' },
    email: {
        optional: true,
        isEmail: true,
        customSanitizer: {
            options: (value: string) => normalizeEmail(value)
        },
        errorMessage: 'Email must be valid',
        custom: {
            options: async (value: string, { req }: any) => {
                const user = await userRepository.findByEmail(value);
                if (user && Number(req.params.id) !== user.id) {
                    throw new Error('Email already in use');
                }
                return true;
            }
        }
    },
    password: { optional: true, isLength: { options: { min: 6 }, errorMessage: 'Password must be at least 6 characters long' } },
    category: {
        optional: true,
        custom: {
            options: (value:number|string) => {
                if(value === undefined || value === null || value === '') return true;
                if(typeof value !== 'number' && typeof value !== 'string'){
                    throw new Error('Category must be a number or string');
                }
                return true;
            }
        }
    },
    categoryId: {
        optional: true,
        isInt: {
            options: { min: 1 },
            errorMessage: 'CategoryId must be a positive integer'
        }
    },
    phoneNumber: UserSchema.phoneNumber,
};
// Edición del propio perfil: solo datos personales, nunca categoría ni contraseña.
export const UserSelfUpdateSchema: Schema = {
    name: { optional: true, isString: true, notEmpty: true, errorMessage: 'Name must be a non-empty string' },
    surname: { optional: true, isString: true, notEmpty: true, errorMessage: 'Surname must be a non-empty string' },
    email: {
        optional: true,
        isEmail: true,
        customSanitizer: {
            options: (value: string) => normalizeEmail(value)
        },
        errorMessage: 'Email must be valid',
        custom: {
            options: async (value: string, { req }: any) => {
                const user = await userRepository.findByEmail(value);
                const currentUserId = Number(req.user?.id);
                if (user && Number(user.id) !== currentUserId) {
                    throw new Error('Email already in use');
                }
                return true;
            }
        }
    },
    phoneNumber: UserSchema.phoneNumber,
};
export const ChangePasswordSchema: Schema = {
    currentPassword: {
        isString: true,
        notEmpty: true,
        errorMessage: 'Current password is required and must be a string'
    },
    newPassword: {
        isString: true,
        notEmpty: true,
        isLength: {
            options: { min: 6 },
            errorMessage: 'New password must be at least 6 characters long'
        },
        errorMessage: 'New password is required and must be a string'
    },
};
async function findAll(req: Request, res: Response): Promise<void> {
    try {
        const users = await userRepository.findAll();
        
        // Formatear la respuesta para excluir información sensible
        const usersResponse = users?.map(user => ({
            id: user.id,
            name: user.name,
            surname: user.surname,
            email: user.email,
            phoneNumber: user.phoneNumber,
            category: user.category,
            createdAt: user.createdAt,
            updatedAt: user.updatedAt
            // password se excluye intencionalmente
        }));

        res.json({ data: usersResponse });
    } catch (e) {
        console.error('Error finding users:', e);
        res.status(500).json({ message: "Internal server error" });
    }
}

async function findOne(req: Request, res: Response): Promise<void> {
    try {
        const userId = Number(req.params.id);
        
        // Validar que el ID sea válido
        if (isNaN(userId) || userId <= 0) {
            res.status(400).json({ message: "Invalid user ID" });
            return;
        }

        const user = await userRepository.findOne(userId);
        if (!user) {
            res.status(404).json({ message: "User not found" });
            return;
        }

        // Excluir información sensible y formatear la respuesta
        const userResponse = { ...user, password: undefined };
        
        res.json({ data: userResponse });
    } catch (e) {
        console.error('Error finding user:', e);
        res.status(500).json({ message: "Internal server error" });
    }
}

async function add(req:Request, res: Response): Promise<void> {
    try {
        const user = req.body.sanitizedInput;
    
        // Hashear la contraseña antes de guardar
        const saltRounds = 10;
        const hashedPassword = await bcrypt.hash(user.password, saltRounds);
        
        user.password = hashedPassword;

        // Seguridad: la categoría enviada en el body se ignora por completo.
        // Todo usuario creado desde este endpoint es de categoría 'user'.
        const defaultCategory = await categoryRepository.findByUsertype(Roles.USER);
        if (!defaultCategory) {
            res.status(500).json({ message: "Default category 'user' not found" });
            return;
        }
        user.category = defaultCategory;
        delete user.categoryId;

        const newUser = await userRepository.add(user);
        const userResponse = { ...newUser, password: undefined }; // Excluir la contraseña del response
        res.status(201).json({
            message: "User created successfully",
            data: userResponse
        });

    } catch(e) {
        console.error('Error creating user:', e);
        res.status(500).json({
            message: "Internal server error",
            error: e
        });
    }
}

async function deleteUser(req: Request, res: Response): Promise<void> {
    try {
        const user = await userRepository.remove(Number(req.params.id));
        if (!user) {
            res.status(404).send({ message: "User not found" });
            return;
        }
        res.send({ message: "User removed successfully" });
    } catch (e) {
        res.status(500).send({ message: e instanceof Error ? e.message : String(e) });
    }
}
async function update(req: Request, res: Response): Promise<void> {
    try {
        const userId = Number(req.params.id);

        if (isNaN(userId) || userId <= 0) {
            res.status(400).send({ message: "Invalid user ID" });
            return;
        }

        const input = req.body.sanitizedInput || {};
        // ensure id is present for repository.update
        input.id = userId;

        // category mapping is handled by the validation middleware; `sanitizedInput` contains the resolved `category` entity if provided

        const result = await userRepository.update(input);

        res.send({ 
            message: "User updated successfully", 
            data: result,
        });
    } catch (e) {
        console.error('Error updating user:', e);
        res.status(500).send({ message: "Internal server error" });
    }
}

async function hasBusiness(req: Request, res: Response): Promise<void>{
    const owner = await userRepository.findOne(Number(req.params.id))
    if(owner){
        const business = await em.findOne(Business,{owner:owner})
        if(business){
            res.send({ data: { hasBusiness: true } })
            return
        }else{
            res.send({ data: { hasBusiness: false } })
            return
        }
    }else{
        res.status(404).send({error:'User not found'})
        return
    }
}

async function getMe(req: Request, res: Response): Promise<void> {
    try {
        const userId = (req as AuthenticatedRequest).user?.id;
        if (!userId) {
            res.status(401).json({ message: "Unauthorized" });
            return;
        }

        // findOneWithPassword evita findOneOrFail y garantiza la categoría poblada;
        // serializeUser excluye el hash de la respuesta.
        const user = await userRepository.findOneWithPassword(Number(userId));
        if (!user) {
            res.status(404).json({ message: "User not found" });
            return;
        }

        res.json({ data: serializeUser(user) });
    } catch (e) {
        console.error('Error getting current user:', e);
        res.status(500).json({ message: "Internal server error" });
    }
}

async function updateMe(req: Request, res: Response): Promise<void> {
    try {
        const userId = Number((req as AuthenticatedRequest).user?.id);
        if (isNaN(userId) || userId <= 0) {
            res.status(401).json({ message: "Unauthorized" });
            return;
        }

        // El middleware de validación ya limitó los campos a name, surname, email y phoneNumber.
        const input = req.body.sanitizedInput || {};
        input.id = userId;

        const result = await userRepository.update(input);
        if (!result) {
            res.status(404).json({ message: "User not found" });
            return;
        }

        res.send({
            message: "User updated successfully",
            data: serializeUser(result),
        });
    } catch (e) {
        console.error('Error updating current user:', e);
        res.status(500).send({ message: "Internal server error" });
    }
}

async function changePassword(req: Request, res: Response): Promise<void> {
    try {
        const userId = Number((req as AuthenticatedRequest).user?.id);
        if (isNaN(userId) || userId <= 0) {
            res.status(401).json({ message: "Unauthorized" });
            return;
        }

        const { currentPassword, newPassword } = req.body.sanitizedInput || {};

        if (typeof newPassword !== 'string' || newPassword.length < 6) {
            res.status(400).json({ message: "La nueva contraseña debe tener al menos 6 caracteres" });
            return;
        }

        const user = await userRepository.findOneWithPassword(userId);
        if (!user) {
            res.status(404).json({ message: "User not found" });
            return;
        }

        const passwordOk = await bcrypt.compare(currentPassword, user.password);
        if (!passwordOk) {
            res.status(401).json({ message: "Contraseña actual incorrecta" });
            return;
        }

        const saltRounds = 10;
        const hashedPassword = await bcrypt.hash(newPassword, saltRounds);
        await userRepository.updatePassword(userId, hashedPassword);

        res.status(200).json({ message: "Contraseña actualizada" });
    } catch (e) {
        console.error('Error changing password:', e);
        res.status(500).json({ message: "Internal server error" });
    }
}

async function register(req:Request, res:Response){ // sin middleware
    try {
        const user = req.body.sanitizedInput;

        // Hashear la contraseña antes de guardar
        const saltRounds = 10;
        const hashedPassword = await bcrypt.hash(user.password, saltRounds);
        user.password = hashedPassword;

        // Asignar categoría por defecto 'user' en el servidor
        const defaultCategory = await categoryRepository.findByUsertype('user');
        if(!defaultCategory){
            res.status(500).json({ message: "Default category 'user' not found" });
            return;
        }
        user.category = defaultCategory;

        const newUser = await userRepository.add(user);

        // Guard strict: add() tipa Promise<User | undefined>.
        if (!newUser?.id) throw new Error('No se pudo crear el usuario');
        const newUserId = newUser.id;

        // Hook de bienvenida: no bloqueante.
        // Si falla la asignación, el registro igual se completa (se loguea el error).
        // El cupón se retiene para enviar el email informativo solo si la asignación tuvo éxito.
        let welcomeCoupon: Coupon | null = null;
        try {
            welcomeCoupon = await couponService.getActiveWelcomeTemplate();
            if (welcomeCoupon?.id !== undefined) {
                // Plantilla = fila única compartida: asignar() crea SOLO el UserCoupon.
                await couponService.asignar(newUserId, welcomeCoupon.id);
            } else {
                // No hay cupón de bienvenida activo → el registro continúa normalmente.
                console.log('[register] No hay cupón de bienvenida activo. Registro continúa sin asignación.');
            }
        } catch (e) {
            welcomeCoupon = null;
            console.error('Welcome coupon assignment failed:', e);
        }

        const userResponse = { ...newUser, password: undefined }; // Excluir la contraseña del response
        res.status(201).json({
            message: "User created successfully",
            data: userResponse
        });

        // Email de bienvenida: fire-and-forget, fuera del ciclo de respuesta.
        // Un fallo de envío solo se loguea; nunca afecta el 201 ni el usuario creado.
        if (welcomeCoupon) {
            const couponForEmail = welcomeCoupon;
            setImmediate(() => {
                void mailService.sendWelcomeEmail(newUser, couponForEmail).catch((e) => {
                    console.error('Welcome email failed:', e);
                });
            });
        }

    } catch(e) {
        // Carrera de registros concurrentes: el chequeo previo de findByEmail()
        // puede pasar en ambos requests; el constraint UNIQUE resuelve el empate.
        if (isDuplicateEmailError(e)) {
            res.status(409).json({ message: "El email ya está registrado" });
            return;
        }

        console.error('Error creating user:', e);
        res.status(500).json({
            message: "Internal server error",
            error: e
        });
    }
}
export { findAll, findOne, deleteUser, update, add, hasBusiness, register, getMe, updateMe, changePassword };
