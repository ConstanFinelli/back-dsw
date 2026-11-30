/**
 * Devuelve la parte 'YYYY-MM-DD' de un Date o string ISO, sin convertir de zona.
 *
 * Para `Date` se usan getters UTC: MikroORM hidrata las columnas
 * `@Property({ type: 'date' })` como medianoche UTC (`...T00:00:00.000Z`), por lo
 * que leer componentes locales en TZ negativas (ej. America/Argentina/Buenos_Aires,
 * UTC-3) devolvería el día anterior.
 */
function toDateOnly(value: Date | string): string {
  if (value instanceof Date) {
    const year = value.getUTCFullYear();
    const month = String(value.getUTCMonth() + 1).padStart(2, '0');
    const day = String(value.getUTCDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : value;
}

/**
 * Parsea 'YYYY-MM-DD' como medianoche en Argentina (UTC-3), la zona usada al
 * formatear los emails. Evita el corrimiento de un día que produce
 * `new Date('YYYY-MM-DD')` (UTC) cuando el servidor corre en otra zona.
 */
export function parseArgentinaDate(value: Date | string): Date {
  return new Date(`${toDateOnly(value)}T00:00:00-03:00`);
}

/**
 * Retorna el inicio del día (00:00:00.000) en hora local para la fecha dada.
 * Asume process.env.TZ configurado (America/Argentina/Buenos_Aires).
 */
export function startOfDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/**
 * Umbral de comparación para valores **date-only** almacenados en `timestamptz`
 * (por ejemplo `Coupon.expiringDate`, que se persiste como el día elegido a las
 * `00:00:00.000Z`: `new Date('YYYY-MM-DD')`).
 *
 * Devuelve la medianoche UTC del día calendario **local** de `date`. Es el
 * umbral que permite comparar por día completo sin corrimiento de zona: un
 * valor `>= startOfDateOnlyDay(now)` corresponde a hoy o a una fecha futura, y
 * `< startOfDateOnlyDay(now)` a una fecha ya pasada. Funciona tanto para
 * valores guardados a medianoche UTC como a medianoche local (03:00Z en
 * America/Argentina/Buenos_Aires).
 */
export function startOfDateOnlyDay(date: Date): Date {
  const local = startOfDay(date);
  return new Date(Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()));
}
