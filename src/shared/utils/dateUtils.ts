/**
 * Helpers de fecha del backend.
 *
 * Ejes temporales:
 * - **date-only**: la columna `date` se representa como string `YYYY-MM-DD`.
 *   MikroORM `DateType` hidrata la columna `date` como **string** `YYYY-MM-DD`,
 *   no como `Date` (aunque las entidades la declaren tipada como `Date`).
 * - **instante**: los turnos se construyen con offset fijo -03:00 (ART sin DST).
 *
 * El proceso corre con `TZ=UTC`; el calendario de negocio se calcula con
 * `BUSINESS_TZ` (America/Argentina/Buenos_Aires).
 */
import { BUSINESS_TZ } from '../../config/env.js';

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_ONLY_ROUNDTRIP_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const BUSINESS_WALL_CLOCK_TIME_RE = /^(\d{2}):(\d{2})(?::([0-5]\d))?$/;

const businessDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Devuelve la parte `YYYY-MM-DD` de un `Date` o string, sin convertir de zona.
 *
 * Para `Date` se usan getters UTC. Para string:
 * - `YYYY-MM-DD` se devuelve tal cual.
 * - ISO 8601 completo (`YYYY-MM-DDTHH:mm:ss...`) se recorta con `slice(0, 10)`.
 * - Cualquier otro formato lanza `Error`.
 */
export function toDateOnlyString(value: Date | string): string {
  if (value instanceof Date) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  if (DATE_ONLY_RE.test(value)) {
    return value;
  }

  const isoPrefix = value.slice(0, 10);
  if (value.length > 10 && value[10] === 'T' && DATE_ONLY_RE.test(isoPrefix)) {
    return isoPrefix;
  }

  throw new Error(
    `Fecha inválida: "${value}". Se esperaba YYYY-MM-DD o un ISO 8601 completo.`
  );
}

/**
 * Alias deprecado de {@link toDateOnlyString}.
 *
 * @deprecated Usar `toDateOnlyString`.
 */
export function toDateOnly(value: Date | string): string {
  return toDateOnlyString(value);
}

/**
 * Parsea `YYYY-MM-DD` como medianoche UTC.
 *
 * Solo acepta el formato date-only: rechaza separadores con slash e ISO
 * completo. Lanza `Error` si el formato o la fecha calendario son inválidos.
 */
export function parseDateOnlyInput(str: string): Date {
  const match = DATE_ONLY_ROUNDTRIP_RE.exec(str);
  if (!match) {
    throw new Error(`Fecha inválida: "${str}". Se esperaba el formato YYYY-MM-DD.`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const result = new Date(Date.UTC(year, month - 1, day));

  if (
    result.getUTCFullYear() !== year ||
    result.getUTCMonth() !== month - 1 ||
    result.getUTCDate() !== day
  ) {
    throw new Error(`Fecha inválida: "${str}". La fecha no existe en el calendario.`);
  }

  return result;
}

/**
 * Convierte una fecha y hora de pared de Argentina (ART, UTC-3, sin DST) al
 * instante UTC correspondiente.
 *
 * Acepta fecha `YYYY-MM-DD` y hora `HH:MM` o `HH:MM:SS` (los segundos se
 * ignoran). Ante cualquier input inválido retorna un `Invalid Date`.
 */
export function businessWallClockToInstant(date: string, time: string): Date {
  const dateMatch = DATE_ONLY_ROUNDTRIP_RE.exec(date);
  const timeMatch = BUSINESS_WALL_CLOCK_TIME_RE.exec(time);
  if (!dateMatch || !timeMatch) {
    return new Date(NaN);
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return new Date(NaN);
  }

  const utcWallClockMs = Date.UTC(year, month - 1, day, hour, minute);
  const utcWallClock = new Date(utcWallClockMs);

  // Rechazar fechas que JS normaliza (ej. 2026-02-31 -> 2026-03-03).
  if (
    utcWallClock.getUTCFullYear() !== year ||
    utcWallClock.getUTCMonth() !== month - 1 ||
    utcWallClock.getUTCDate() !== day
  ) {
    return new Date(NaN);
  }

  // ART = UTC-3 sin DST: la hora de pared es 3 horas menos que UTC.
  return new Date(utcWallClockMs + 3 * 60 * 60 * 1000);
}

/**
 * Retorna la medianoche UTC del día calendario de negocio de `now` en
 * `BUSINESS_TZ`. Asume `TZ=UTC` en el proceso; usa `BUSINESS_TZ` para el
 * calendario de negocio.
 */
export function startOfDateOnlyDay(now: Date): Date {
  const parts = businessDateFormatter.formatToParts(now);
  const getPart = (type: 'year' | 'month' | 'day'): number =>
    Number(parts.find((part) => part.type === type)?.value);

  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');

  return new Date(Date.UTC(year, month - 1, day));
}
