/**
 * Bootstrap de entorno.
 *
 * IMPORTANTE: este módulo debe ser el PRIMER import de cada entrypoint
 * (ver `src/app.ts`). En ESM los imports se evalúan en orden y antes que el
 * cuerpo del módulo, por lo que poner `dotenv.config()` directamente en
 * `app.ts` NO alcanzaría: los módulos importados (ORM, jobs) ya se habrían
 * evaluado. El código de nivel superior de este módulo sí corre antes que
 * cualquier otro módulo importado después.
 */
import dotenv from 'dotenv';

dotenv.config();

// Node resuelve el timezone del proceso a partir de `process.env.TZ`.
// Fijarlo acá (y no después de los imports) garantiza que tanto Node
// (`Date` con componentes locales) como PostgreSQL (SET timezone del pool en
// `shared/db/orm.config.ts`) usen la misma zona horaria.
//
// Se asigna UTC de forma explícita (sin fallback ni lectura de .env): toda la
// lógica de instantes trabaja en UTC. El valor configurado en `.env` debe
// coincidir con este literal.
process.env.TZ = 'UTC';

// Zona horaria del negocio para cálculos de fecha calendario. Es obligatoria
// para evitar el RangeError tardío de Intl al formatear con una zona inválida
// o vacía. Se valida acá, en el primer import del entrypoint.
const businessTz = process.env.BUSINESS_TZ;

if (!businessTz) {
    throw new Error(
        'BUSINESS_TZ no está definida. Configurala en el entorno (por ejemplo BUSINESS_TZ=America/Argentina/Buenos_Aires).'
    );
}

export const BUSINESS_TZ: string = businessTz;
