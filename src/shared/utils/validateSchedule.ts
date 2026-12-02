/**
 * Validación pura del horario semanal de un negocio.
 *
 * Contrato: 7 entradas, una por día (1=Lunes ... 7=Domingo), sin duplicados.
 * Cada día puede estar abierto (`open`/`close` como `HH:MM`) o cerrado
 * (`open` y `close` ambos nullish). No depende de Express, DB ni estado
 * global, para poder testearse como función pura.
 */

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

// 1=Lunes ... 7=Domingo (mismo mapeo que el frontend)
const DAY_NAMES: Record<number, string> = {
    1: 'Monday',
    2: 'Tuesday',
    3: 'Wednesday',
    4: 'Thursday',
    5: 'Friday',
    6: 'Saturday',
    7: 'Sunday',
};

const dayLabel = (day: number): string =>
    `Day ${day} (${DAY_NAMES[day] ?? 'unknown'})`;

export interface ValidateScheduleResult {
    valid: boolean;
    message?: string;
}

export function validateSchedule(schedule: any[]): ValidateScheduleResult {
    if (!Array.isArray(schedule)) {
        return { valid: false, message: 'Schedule must be an array' };
    }

    if (schedule.length !== 7) {
        return { valid: false, message: `Schedule must have exactly 7 days (received ${schedule.length})` };
    }

    const days = new Set<number>();
    for (const item of schedule) {
        // Guard para entradas null/undefined/no-objeto
        if (!item || typeof item !== 'object') {
            return { valid: false, message: 'Each schedule entry must be an object' };
        }

        if (!Number.isInteger(item.day) || item.day < 1 || item.day > 7) {
            return { valid: false, message: `Invalid day value: ${item.day}. Day must be an integer between 1 and 7` };
        }

        if (days.has(item.day)) {
            return { valid: false, message: `Duplicate day: ${dayLabel(item.day)}` };
        }
        days.add(item.day);

        const openIsNull = item.open == null;
        const closeIsNull = item.close == null;
        const isOpen = !openIsNull && !closeIsNull;
        const isClosed = openIsNull && closeIsNull;

        if (!isOpen && !isClosed) {
            const missing = openIsNull ? 'close' : 'open';
            return {
                valid: false,
                message: `${dayLabel(item.day)}: if ${missing === 'close' ? 'open is null' : 'close is null'}, ${missing} must also be null`,
            };
        }

        if (isOpen) {
            if (typeof item.open !== 'string' || !TIME_REGEX.test(item.open)) {
                return { valid: false, message: `${dayLabel(item.day)}: invalid open time "${item.open}" (expected HH:MM)` };
            }
            if (typeof item.close !== 'string' || !TIME_REGEX.test(item.close)) {
                return { valid: false, message: `${dayLabel(item.day)}: invalid close time "${item.close}" (expected HH:MM)` };
            }
            if (item.open === item.close) {
                return { valid: false, message: `${dayLabel(item.day)}: open and close times must be different (got ${item.open})` };
            }
        }
    }

    return { valid: true };
}
