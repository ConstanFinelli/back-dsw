import dotenv from 'dotenv';
dotenv.config();

import { Options } from '@mikro-orm/core';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';

const clientUrl = process.env.DB_CLIENT_URL;
const dbName = process.env.DB_NAME;
const user = process.env.DB_USER;
const password = process.env.DB_PASSWORD;
const host = process.env.DB_HOST;
const port = process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : undefined;
const debug = process.env.DB_DEBUG === 'true';

if (!clientUrl && !dbName) {
  throw new Error('No database specified. Please set DB_CLIENT_URL or DB_NAME in your environment.');
}

// La conexión de PostgreSQL trabaja siempre en UTC. El literal debe coincidir con
// `process.env.TZ = 'UTC'` fijado en `src/config/env.ts` (primer import de app.ts);
// si divergen, Node y la base evaluarían los mismos instantes en zonas distintas.
// Es obligatorio aplicar el SET acá porque pg ignora silenciosamente la opción
// driverOptions.timezone (a diferencia de mysql2).
const DB_TIMEZONE = 'UTC';

// MikroORM 6 no expone `onConnect` (es API de v7). El hook equivalente soportado
// por knex es `pool.afterCreate`, que corre en cada conexión nueva. Se ejecuta un
// SET en lugar de mandar startup params (`-c timezone=...`), que PgBouncer rechaza.
const pool: Options['pool'] = {
  afterCreate: (conn: any, done: (err: Error | null, conn: any) => void) => {
    conn.query(`SET timezone = '${DB_TIMEZONE}'`, (err: Error | null) => done(err, conn));
  },
};

const shared = {
  driver: PostgreSqlDriver,
  debug,
  pool,
  entities: ['dist/**/*.entities.js'],
  entitiesTs: ['src/**/*.entities.ts'],
  extensions: [Migrator],
  migrations: {
    path: 'dist/migrations',
    pathTs: 'src/migrations',
    glob: '!(*.d).{js,ts}',
    transactional: true,
    allOrNothing: true,
  },
  driverOptions: {
    // MikroORM/knex solo aplican las opciones del driver dentro de `connection`.
    // `ssl` a nivel raíz se ignora silenciosamente y Neon rechaza la conexión.
    connection: {
      ssl: process.env.DB_SSL === 'true'
        ? { rejectUnauthorized: false }
        : undefined,
    },
  },
};

export const config: Options = clientUrl
  ? {
      ...shared,
      clientUrl,
    }
  : {
      ...shared,
      dbName: dbName!,
      user,
      password,
      host,
      port,
    };

export default config;
