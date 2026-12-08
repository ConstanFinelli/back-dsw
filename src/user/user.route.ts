import { Router } from "express";
import {
    findAll,
    add,
    findOne,
    update,
    deleteUser,
    hasBusiness,
    register,
    getMe,
    updateMe,
    changePassword,
    UserSchema,
    UserRegisterSchema,
    UserUpdateSchema,
    UserSelfUpdateSchema,
    ChangePasswordSchema
} from "./user.controller.js";
import { authenticateWithCategories } from "../middlewares/auth.middleware.js";
import { registerLimiter } from "../middlewares/rateLimit.middleware.js";
import { Roles } from '../constants/roles.js';
import { validateSchemaWithParams } from "../middlewares/schemaValidation.middleware.js";
export const userRouter = Router();

const allowedFields = ['name', 'surname', 'email', 'password', 'category', 'categoryId', 'phoneNumber'];
const allowedFieldsUpdate = ['name', 'surname', 'email', 'phoneNumber'];
const allowedFieldsSelfUpdate = ['name', 'surname', 'email', 'phoneNumber'];
const allowedFieldsChangePassword = ['currentPassword', 'newPassword'];
const allowedFieldsRegister = ['name', 'surname', 'email', 'password', 'phoneNumber'];

// Endpoints de la cuenta autenticada (cualquier rol)
userRouter.get("/me", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), getMe);
userRouter.patch("/me", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), validateSchemaWithParams(UserSelfUpdateSchema, allowedFieldsSelfUpdate), updateMe);
userRouter.post("/change-password", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), validateSchemaWithParams(ChangePasswordSchema, allowedFieldsChangePassword), changePassword);

// CRUD de usuarios: exclusivo de administradores
userRouter.get("/findAll", authenticateWithCategories([Roles.ADMIN]), findAll);
userRouter.post("/add", authenticateWithCategories([Roles.ADMIN]), validateSchemaWithParams(UserSchema, allowedFields), add);
userRouter.post("/register", registerLimiter, validateSchemaWithParams(UserRegisterSchema, allowedFieldsRegister), register);
userRouter.get("/findOne/:id", authenticateWithCategories([Roles.ADMIN]), findOne);
userRouter.put("/update/:id", authenticateWithCategories([Roles.ADMIN]), validateSchemaWithParams(UserUpdateSchema, allowedFieldsUpdate), update);
userRouter.delete("/delete/:id", authenticateWithCategories([Roles.ADMIN]), deleteUser);
userRouter.get("/hasBusiness/:id", authenticateWithCategories([Roles.ADMIN]), hasBusiness);
