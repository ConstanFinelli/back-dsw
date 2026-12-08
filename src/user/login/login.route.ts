import { Router } from "express";
import { login } from "./login.controller.js";
import { loginLimiter } from "../../middlewares/rateLimit.middleware.js";

export const loginRouter = Router();

loginRouter.post("/", loginLimiter, login);