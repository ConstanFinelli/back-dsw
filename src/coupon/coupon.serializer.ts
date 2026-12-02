import { Collection, wrap } from '@mikro-orm/core';
import { toDateOnlyString } from '../shared/utils/dateUtils.js';
import type { Coupon } from './coupon.entities.js';
import type { UserCoupon } from '../user_coupon/user_coupon.entities.js';

/**
 * POJO con el contrato JSON de MikroORM, omitiendo colecciones vacías.
 *
 * `wrap(entity).toObject()` respeta las relaciones no populadas (PK escalar) y
 * omite colecciones no inicializadas, pero en MikroORM 6 las colecciones de
 * entidades nuevas (creadas con `em.create`) arrancan inicializadas y vacías,
 * por lo que `toObject()` las emitiría como `[]`. El contrato de respuesta no
 * incluye colecciones vacías.
 */
function toContractObject(entity: object): Record<string, unknown> {
  const obj = wrap(entity).toObject() as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    const source = (entity as Record<string, unknown>)[key];
    if (source instanceof Collection && Array.isArray(value) && value.length === 0) {
      delete obj[key];
    }
  }
  return obj;
}

/**
 * Serializa un cupón para las respuestas HTTP: normaliza `expiringDate` (Date
 * en runtime) a date-only `YYYY-MM-DD` y preserva el resto de los campos.
 *
 * `wrap(c).toObject()` evita el drift del spread directo: respeta el contrato
 * JSON de MikroORM para relaciones no populadas (PK escalar) y omite las
 * colecciones no inicializadas/vacías.
 */
export function serializeCoupon(c: Coupon | null | undefined) {
  if (!c) return null;
  return {
    ...toContractObject(c),
    expiringDate: toDateOnlyString(c.expiringDate),
  };
}

/**
 * Serializa una asignación de cupón, normalizando el cupón anidado si está
 * populado.
 *
 * `wrap(coupon).isInitialized()` distingue un cupón populado (entidad cargada)
 * de una referencia no populada. En MikroORM 6 una referencia expone todas las
 * propiedades de la metadata como `undefined`, por lo que `'expiringDate' in
 * coupon` no sirve como detección. Si no está populado se conserva el PK
 * escalar que ya produjo `wrap(uc).toObject()`.
 */
export function serializeUserCoupon(uc: UserCoupon) {
  const obj = toContractObject(uc);
  const coupon = uc.coupon;
  return {
    ...obj,
    coupon: coupon && wrap(coupon).isInitialized()
      ? serializeCoupon(coupon as Coupon)
      : obj.coupon,
  };
}
