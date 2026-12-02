import express from 'express';
import { RequestContext } from '@mikro-orm/core';
import { loginRouter } from '../../src/user/login/login.route.js';
import { userRouter } from '../../src/user/user.route.js';
import { orm } from '../../src/shared/db/orm.js';

/**
 * App Express mínima para tests de integración.
 *
 * Reutiliza los routers de producción sin arrancar `src/app.ts` (jobs, listen,
 * seeding), y replica el middleware de contexto de MikroORM que la app real
 * registra globalmente: sin él, los EntityManager globales no pueden usarse en
 * operaciones de contexto.
 */
export function createMiniApp() {
  const app = express();

  app.use(express.json());
  app.use((_req, _res, next) => {
    RequestContext.create(orm.em, next);
  });

  app.use('/api/login', loginRouter);
  app.use('/api/users', userRouter);

  return app;
}
