import { createToken } from "../../middlewares/auth.middleware.js";
import { UserRepository } from '../user.repository.js'
import { Category } from "../../category/category.entities.js";
import { Request, Response } from "express";
import { User } from '../user.entities.js'
import bcrypt from "bcryptjs";
import { add } from "../user.controller.js";
import orm from "../../shared/db/orm.js";
import { normalizeEmail } from "../../shared/utils/emailNormalizer.js";

const repository = new UserRepository()
const em = orm.em.fork()

export async function login(req:Request, res:Response){
    if(!req.body.email || !req.body.password){
        res.status(400).send({error:'Indicar mail y/o contraseña'})
        return;
    } // verifica campos vacios

    const toLog = new User();
    // Misma normalización conservadora que aplica el registro (emailNormalizer)
    toLog.email = normalizeEmail(req.body.email);
    const saltRounds = 10;
    const hashedPassword = await bcrypt.hash(req.body.password, saltRounds); // hashea la contraseña para comparar
    toLog.password = hashedPassword

    const userFound = await repository.findByEmail(toLog.email) // busca por email
    if(!userFound){
        // Respuesta genérica: no revelar si el email está registrado (anti user enumeration)
        res.status(401).send({error:'Email o contraseña incorrectos'})
        return
    }
    const passwordOk = await bcrypt.compare(req.body.password, userFound.password) // compara las contraseñas hasheadas
    if(!passwordOk){
        // Mismo mensaje y status que el caso "email inexistente"
        res.status(401).send({error:'Email o contraseña incorrectos'})
        return
    }
    const token = createToken(userFound) 
    res.status(200).send({ data: { token } }) // crea y devuelve el token
}