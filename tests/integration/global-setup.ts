import { execFileSync } from 'node:child_process';

/**
 * Provisiona una base PostgreSQL efímera para los tests de integración.
 *
 * Se usa un contenedor Docker con el directorio de datos en `tmpfs`: cada run
 * arranca con una base vacía y el contenedor se elimina al finalizar, de modo
 * que los tests son repetibles y no tocan ninguna base compartida.
 *
 * Si el entorno define `TEST_DB_CLIENT_URL`, no se levanta nada: se asume que
 * el usuario provee una base de test propia.
 */

const CONTAINER_NAME = 'dsw-backend-postgres-test';
const IMAGE = 'postgres:16';
const HOST_PORT = 55432;
const READY_TIMEOUT_MS = 60_000;

function docker(args: string[], ignoreErrors = false): string {
  try {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (ignoreErrors) return '';
    throw error;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilReady(): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const output = docker(
      ['exec', CONTAINER_NAME, 'pg_isready', '-U', 'postgres', '-d', 'postgres'],
      true
    );
    if (output.includes('accepting connections')) return;
    await sleep(500);
  }

  throw new Error(
    `La base de tests no respondió en ${READY_TIMEOUT_MS}ms. ` +
      `Verificá que Docker esté disponible (docker ps) o definí TEST_DB_CLIENT_URL.`
  );
}

export default async function globalSetup(): Promise<(() => Promise<void>) | void> {
  if (process.env.TEST_DB_CLIENT_URL) return;

  // Imagen de PostgreSQL (se descarga sólo la primera vez).
  if (!docker(['image', 'inspect', IMAGE], true)) {
    docker(['pull', IMAGE]);
  }

  // Limpia restos de un run anterior que haya quedado colgado.
  docker(['rm', '-f', CONTAINER_NAME], true);

  docker([
    'run',
    '-d',
    '--rm',
    '--name',
    CONTAINER_NAME,
    '-e',
    'POSTGRES_PASSWORD=postgres',
    '-e',
    'POSTGRES_DB=postgres',
    '-p',
    `${HOST_PORT}:5432`,
    '--tmpfs',
    '/var/lib/postgresql/data',
    IMAGE,
  ]);

  await waitUntilReady();

  return async () => {
    docker(['stop', CONTAINER_NAME], true);
  };
}
