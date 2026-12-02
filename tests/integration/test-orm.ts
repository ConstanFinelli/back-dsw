import { MikroORM } from '@mikro-orm/core';
import config from '../../src/shared/db/orm.config.js';
import { Business } from '../../src/business/business.entities.js';
import { Category } from '../../src/category/category.entities.js';
import { Coupon } from '../../src/coupon/coupon.entities.js';
import { Locality } from '../../src/locality/locality.entities.js';
import { Payment } from '../../src/payment/payment.entities.js';
import { Pitch } from '../../src/pitch/pitch.entities.js';
import { Reservation } from '../../src/reservation/reservation.entities.js';
import { UserCoupon } from '../../src/user_coupon/user_coupon.entities.js';
import { User } from '../../src/user/user.entities.js';

/**
 * Instancia de MikroORM para los tests de integración.
 *
 * Vitest reemplaza `src/shared/db/orm.ts` por este módulo (ver `vitest.config.ts`).
 * ¿Por qué? La configuración de producción descubre entidades por glob
 * (`entitiesTs` apunta a los archivos `.entities.ts` de `src`) y deja que
 * MikroORM las importe en runtime. Bajo Vitest esos imports ocurren fuera del
 * pipeline de transformación de Vite, y Node 24 intenta interpretar los `.ts`
 * como JS plano: los decoradores (`@Entity()`) producen un `SyntaxError`.
 *
 * La solución es pasar las clases de entidad explícitamente (ya transformadas por
 * Vite). El resto de la configuración — conexión, migraciones, pool, timezone —
 * se reutiliza tal cual desde `src/shared/db/orm.config.ts`, y la conexión apunta
 * a la base efímera definida en `tests/setup.ts`.
 */
export const orm = await MikroORM.init({
  ...config,
  entities: [
    Business,
    Category,
    Coupon,
    Locality,
    Payment,
    Pitch,
    Reservation,
    UserCoupon,
    User,
  ],
  entitiesTs: [],
});

export default orm;
