/**
 * Variables de entorno para la suite de tests.
 *
 * Se ejecuta ANTES de que cada archivo de test importe módulos del proyecto.
 * Esto es crítico porque `src/config/env.ts` valida `BUSINESS_TZ` al importarse
 * y `src/shared/db/orm.config.ts` lee la configuración de la base en el mismo
 * momento (top-level). `dotenv` no sobreescribe variables ya presentes, por lo
 * que fijarlas acá garantiza que los tests NUNCA usen la base del `.env`
 * (Neon/producción).
 *
 * Permite apuntar a otra base mediante `TEST_DB_CLIENT_URL`; si no está
 * definida se usa la base efímera que levanta `tests/integration/global-setup.ts`.
 */
process.env.TZ = 'UTC';
process.env.BUSINESS_TZ = 'America/Argentina/Buenos_Aires';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.DB_CLIENT_URL =
  process.env.TEST_DB_CLIENT_URL ?? 'postgresql://postgres:postgres@127.0.0.1:55432/postgres';
process.env.DB_SSL = 'false';
process.env.DB_DEBUG = 'false';
process.env.NODE_ENV = 'test';
// Evita que un job de correo intente usar credenciales reales si algún test
// llegara a tocar el servicio de mails.
process.env.SMTP_HOST = '';
