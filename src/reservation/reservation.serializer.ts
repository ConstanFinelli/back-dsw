import { Collection, wrap } from '@mikro-orm/core';
import { toDateOnlyString } from '../shared/utils/dateUtils.js';
import type { Reservation } from './reservation.entities.js';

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
 * Serializa una reserva para las respuestas HTTP: normaliza `ReservationDate`
 * (hidratada como string `YYYY-MM-DD`) a date-only y preserva el resto de los
 * campos y relaciones populadas.
 *
 * Se usa `wrap(r).toObject()` en lugar del spread directo para respetar el
 * contrato JSON de MikroORM: relaciones no populadas se emiten como PK escalar
 * y las colecciones no inicializadas/vacías se omiten (el spread las convertía
 * en objetos `{id}` y arrays vacíos).
 */
export function serializeReservation(r: Reservation) {
  return {
    ...toContractObject(r),
    ReservationDate: toDateOnlyString(r.ReservationDate),
  };
}

/**
 * Serializa un slot ocupado (`ReservationDate` + `ReservationTime`), omitiendo
 * el resto de las columnas de la reserva.
 */
export function serializeReservationSlots(
  r: Pick<Reservation, 'ReservationDate' | 'ReservationTime'>
) {
  return {
    ReservationDate: toDateOnlyString(r.ReservationDate),
    ReservationTime: r.ReservationTime,
  };
}
