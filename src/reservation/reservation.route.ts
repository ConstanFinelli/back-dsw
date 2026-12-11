import { Router } from "express";
import { findAll, findAllFromUser, findOne, add, remove, update, findByBusiness, findOccupiedSlotsByPitch, ReservationSchema, cancel, confirm, rate, validateDateTime, triggerRemindersManually, sendTestReminder } from "./reservation.controller.js";
import { authenticateWithCategories } from "../middlewares/auth.middleware.js";
import { verifyReservationOwnership, validateReservationOwnership, verifyUserOwnership, verifyBusinessIdOwnership } from "../middlewares/auth.RolValidation.js";
import { Roles } from "../constants/roles.js";
import { validateSchemaWithParams } from "../middlewares/schemaValidation.middleware.js";
import { validateBusinessActive } from "../middlewares/businessActive.middleware.js";
export const reservationRouter = Router(); // cambio de export y nombre de router para facilidad en app.ts

const allowedFields = ["user", "pitch", "ReservationTime", "ReservationDate", "status", "pitchRating", "userCouponId"];

reservationRouter.get("/findAll", authenticateWithCategories([Roles.ADMIN]), findAll);

reservationRouter.get("/findAllFromUser/:id", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), verifyUserOwnership, findAllFromUser);

reservationRouter.get("/findOne/:id", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), verifyReservationOwnership, findOne);

reservationRouter.post(
  "/add",
  authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]),
  validateReservationOwnership,
  validateSchemaWithParams(ReservationSchema, allowedFields),
  validateBusinessActive,
  validateDateTime,
  add
);

// Solo ADMIN y OWNER: el cliente usa /confirm/:id, /cancel/:id y /rate/:id.
reservationRouter.put(
  "/update/:id",
  authenticateWithCategories([Roles.ADMIN, Roles.OWNER]),
  verifyReservationOwnership,
  validateSchemaWithParams(ReservationSchema, allowedFields),
  update
);

reservationRouter.put("/cancel/:id", authenticateWithCategories([Roles.ADMIN, Roles.USER, Roles.OWNER]), verifyReservationOwnership, cancel);

/**
 * Confirmación manual SOLO para ADMIN (herramienta de testing).
 * En producción la transición pendiente_pago -> confirmada la dispara
 * exclusivamente el polling de Mercado Pago; ningún cliente puede forzarla.
 */
reservationRouter.put("/confirm/:id", authenticateWithCategories([Roles.ADMIN]), verifyReservationOwnership, confirm);

reservationRouter.put(
    '/rate/:id',
    authenticateWithCategories([Roles.USER, Roles.OWNER, Roles.ADMIN]),
    rate
);

reservationRouter.delete("/remove/:id", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), verifyReservationOwnership, remove);

reservationRouter.get("/findByBusiness/:businessId", authenticateWithCategories([Roles.ADMIN, Roles.OWNER]), verifyBusinessIdOwnership, findByBusiness); 

reservationRouter.get("/findOccupiedSlotsByPitch/:pitchId", authenticateWithCategories([Roles.ADMIN, Roles.OWNER, Roles.USER]), findOccupiedSlotsByPitch);

reservationRouter.post("/trigger-reminders", authenticateWithCategories([Roles.ADMIN]), triggerRemindersManually);

reservationRouter.post("/test-reminder/:id", authenticateWithCategories([Roles.ADMIN]), verifyReservationOwnership, sendTestReminder);