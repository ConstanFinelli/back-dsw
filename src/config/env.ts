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
import { normalizeEmail } from '../shared/utils/emailNormalizer.js';

dotenv.config();

// Validación de NODE_ENV (OBLIGATORIO)
const REQUIRED_NODE_ENVS = ['development', 'test', 'production'];
const nodeEnv = process.env.NODE_ENV;

if (!nodeEnv) {
  console.error('❌ ERROR CRÍTICO: NODE_ENV no está definido');
  console.error('   La aplicación debe ejecutarse con NODE_ENV definido');
  console.error('   Valores válidos: development, test, production');
  process.exit(1);
}

if (!REQUIRED_NODE_ENVS.includes(nodeEnv)) {
  console.error(`❌ ERROR CRÍTICO: NODE_ENV='${nodeEnv}' no es válido`);
  console.error('   Valores válidos: development, test, production');
  process.exit(1);
}

if (nodeEnv !== 'test') {
  console.log(`✅ NODE_ENV: ${nodeEnv}`);
}

export { nodeEnv };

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

// Validación del formato de JWT_EXPIRES_IN.
// Formato esperado: número seguido de unidad (s=segundos, m=minutos, h=horas, d=días)
// Ejemplos válidos: "30s", "15m", "1h", "7d"
// Ejemplos inválidos: "abc", "3600" (sin unidad), "1 hour", ""
const jwtExpiresIn = process.env.JWT_EXPIRES_IN || '1h';
const jwtExpiresRegex = /^\d+[smhd]$/;

if (!jwtExpiresRegex.test(jwtExpiresIn)) {
    throw new Error(
        '\n\n' +
        '╔══════════════════════════════════════════════════════════════════╗\n' +
        '║  ❌ Error de configuración: JWT_EXPIRES_IN inválido            ║\n' +
        '╚══════════════════════════════════════════════════════════════════╝\n\n' +
        `Valor encontrado: "${jwtExpiresIn}"\n\n` +
        'Formato requerido:\n' +
        '  • Número seguido de una unidad de tiempo\n' +
        '  • Unidades válidas:\n' +
        '      s = segundos\n' +
        '      m = minutos\n' +
        '      h = horas\n' +
        '      d = días\n\n' +
        'Ejemplos válidos:\n' +
        '  • 30s  → 30 segundos\n' +
        '  • 15m  → 15 minutos\n' +
        '  • 1h   → 1 hora\n' +
        '  • 7d   → 7 días\n\n' +
        'Ejemplos inválidos:\n' +
        '  • abc      → debe contener números\n' +
        '  • 3600     → falta la unidad\n' +
        '  • 1 hour   → unidad no reconocida\n\n' +
        'Solución:\n' +
        '  Editá tu archivo .env y configurá JWT_EXPIRES_IN con un valor válido.\n' +
        '  Por ejemplo: JWT_EXPIRES_IN=1h\n'
    );
}

export const JWT_EXPIRES_IN: string = jwtExpiresIn;

// Admin inicial: opcional en desarrollo, obligatorio en producción.
// Los strings vacíos o compuestos solo por whitespace se consideran ausentes.
const adminEmailRaw = process.env.ADMIN_EMAIL?.trim();
const adminPasswordEnv = process.env.ADMIN_PASSWORD;
const adminPassword =
    typeof adminPasswordEnv === 'string' && adminPasswordEnv.trim() !== ''
        ? adminPasswordEnv
        : undefined;

// En tests se omiten TODAS las validaciones para no acoplar la suite al
// entorno de despliegue.
if (nodeEnv !== 'test') {
    // El par debe ser consistente: si una está definida, la otra también.
    if (adminEmailRaw && !adminPassword) {
        console.error('❌ ADMIN_EMAIL está definida pero ADMIN_PASSWORD falta');
        process.exit(1);
    }
    if (!adminEmailRaw && adminPassword) {
        console.error('❌ ADMIN_PASSWORD está definida pero ADMIN_EMAIL falta');
        process.exit(1);
    }

    // Fail-fast en producción: sin credenciales configuradas no se puede
    // garantizar un administrador inicial seguro.
    if (nodeEnv === 'production') {
        if (!adminEmailRaw || !adminPassword) {
            console.error(
                '❌ ADMIN_EMAIL y ADMIN_PASSWORD son obligatorias en producción. ' +
                'Definilas en el entorno antes de iniciar la aplicación.'
            );
            process.exit(1);
        }

        // Nunca aceptar el placeholder de ejemplo en producción.
        if (
            adminPassword === '<CAMBIAR_EN_PRODUCCION>' ||
            adminPassword === 'cambiar-en-produccion-123'
        ) {
            console.error('❌ ADMIN_PASSWORD no puede ser el valor de ejemplo en producción');
            process.exit(1);
        }
    }

    // Longitud mínima solo si la variable está definida (no rompe tests).
    if (adminPassword && adminPassword.length < 8) {
        console.error('❌ ADMIN_PASSWORD debe tener al menos 8 caracteres');
        process.exit(1);
    }
    // Validación de variables críticas obligatorias en producción
    if (nodeEnv === 'production') {
        const criticalVars = [
            { name: 'JWT_SECRET', value: process.env.JWT_SECRET },
            { name: 'CORS_ORIGIN', value: process.env.CORS_ORIGIN },
            { name: 'FRONTEND_URL', value: process.env.FRONTEND_URL },
            { name: 'TRUST_PROXY', value: process.env.TRUST_PROXY }
        ];

        const missingVars = criticalVars
            .filter(v => !v.value || v.value.trim() === '')
            .map(v => v.name);

        if (missingVars.length > 0) {
            console.error(
                `❌ Las siguientes variables son obligatorias en producción: ${missingVars.join(', ')}`
            );
            process.exit(1);
        }

        // 1. JWT_SECRET: nunca aceptar el placeholder de ejemplo en producción.
        const jwtSecretEnv = process.env.JWT_SECRET;
        if (jwtSecretEnv === 'super-secret-jwt-key-cambiar-en-produccion-123456789') {
            console.error('❌ JWT_SECRET no puede ser el valor de ejemplo del .env.example');
            process.exit(1);
        }

        // 2. CORS_ORIGIN: debe apuntar a un dominio real, no a localhost.
        const corsOrigin = process.env.CORS_ORIGIN;
        if (corsOrigin && (corsOrigin.includes('localhost') || corsOrigin.includes('127.0.0.1'))) {
            console.error('❌ CORS_ORIGIN no puede ser localhost en producción');
            process.exit(1);
        }

        // 3. FRONTEND_URL: no localhost y siempre HTTPS.
        const frontendUrl = process.env.FRONTEND_URL;
        if (frontendUrl && (frontendUrl.includes('localhost') || frontendUrl.includes('127.0.0.1'))) {
            console.error('❌ FRONTEND_URL no puede ser localhost en producción');
            process.exit(1);
        }
        if (frontendUrl && !frontendUrl.startsWith('https://')) {
            console.error('❌ FRONTEND_URL debe usar HTTPS en producción (debe empezar con https://)');
            process.exit(1);
        }

        // 4. TRUST_PROXY: entero ≥ 1 (1 en Render, 2 si hay Cloudflare delante).
        const trustProxy = process.env.TRUST_PROXY;
        const trustProxyNum = Number(trustProxy);
        if (!Number.isInteger(trustProxyNum) || trustProxyNum < 1) {
            console.error(
                '❌ TRUST_PROXY debe ser un entero ≥ 1 en producción (usar "1" para Render, "2" si hay Cloudflare)'
            );
            process.exit(1);
        }

        // 5. DB_SSL: la conexión a la base de datos debe ser cifrada.
        const dbSsl = process.env.DB_SSL;
        if (dbSsl !== 'true') {
            console.error('❌ DB_SSL debe ser "true" en producción para conexión segura a la base de datos');
            process.exit(1);
        }
    }
}

// El email se normaliza con la misma regla que usa el login (incluye Gmail).
export const ADMIN_EMAIL: string | undefined = adminEmailRaw
    ? normalizeEmail(adminEmailRaw)
    : undefined;

// Nunca loguear este valor.
export const ADMIN_PASSWORD: string | undefined = adminPassword;
