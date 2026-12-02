import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vitest/config';

const testOrmModule = fileURLToPath(new URL('./tests/integration/test-orm.ts', import.meta.url));

/**
 * Redirige la instancia real de MikroORM a la versión apta para tests.
 *
 * La configuración de producción descubre entidades por glob (`entitiesTs`
 * apunta a los archivos `.entities.ts` de `src`) y deja que MikroORM las importe
 * en runtime. Bajo Vitest ese import ocurre fuera del pipeline de transformación
 * de Vite y Node 24 intenta interpretar los `.ts` como JS plano: los decoradores
 * (`@Entity()`) producen un `SyntaxError`. `tests/integration/test-orm.ts`
 * reutiliza la misma configuración pero declara las entidades de forma explícita.
 *
 * Se implementa como plugin (y no con `resolve.alias`) porque los imports son
 * relativos (`../shared/db/orm.js`) y llegan desde distintos niveles del árbol.
 */
const ormTestAlias: Plugin = {
  name: 'test-orm-alias',
  enforce: 'pre',
  resolveId(source) {
    if (/(^|\/)shared\/db\/orm\.js$/.test(source)) {
      return testOrmModule;
    }
    return null;
  },
};

/**
 * Configuración de Vitest.
 *
 * Incluye:
 * - Tests unitarios: archivos `.test.ts` dentro de `src` (sin infraestructura).
 * - Tests de integración: archivos `.test.ts` dentro de `tests`, contra una base
 *   PostgreSQL efímera levantada por `tests/integration/global-setup.ts`
 *   (contenedor Docker con datos en tmpfs, eliminado al finalizar).
 *
 * `npm run test:integration` filtra los archivos de `tests/integration`. El
 * `globalSetup` y el `setupFiles` son idempotentes en ambos casos.
 */
export default defineConfig({
  plugins: [ormTestAlias],
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    globalSetup: ['./tests/integration/global-setup.ts'],
    setupFiles: ['./tests/setup.ts'],
    // Los tests de integración comparten una única base: se ejecutan en serie.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
  },
});
