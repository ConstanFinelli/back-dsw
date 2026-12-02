import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import type { Express } from 'express';
import { createMiniApp } from './mini-app.js';
import { orm } from '../../src/shared/db/orm.js';
import { User } from '../../src/user/user.entities.js';
import { Category } from '../../src/category/category.entities.js';
import { Roles } from '../../src/constants/roles.js';

/**
 * Test 4 — Login + acceso a endpoint protegido (integración HTTP real).
 *
 * Se levanta una app Express mínima con los routers de producción contra una
 * base PostgreSQL efímera (ver `global-setup.ts`). El token usado en el test de
 * acceso protegido se obtiene del propio endpoint de login, de modo que se
 * valida la cadena completa: credenciales → JWT firmado → middleware de auth →
 * controlador protegido.
 */

const app: Express = createMiniApp();

const ADMIN_EMAIL = 'auth.integration.admin@example.com';
const ADMIN_PASSWORD = 'secret123';

beforeAll(async () => {
  // Base limpia + esquema derivado de las entidades.
  await orm.getSchemaGenerator().refreshDatabase();

  const em = orm.em.fork();
  const adminCategory = em.create(Category, {
    description: 'Administrador',
    usertype: Roles.ADMIN,
  });

  em.create(User, {
    name: 'Auth',
    surname: 'Integration',
    email: ADMIN_EMAIL,
    password: await bcrypt.hash(ADMIN_PASSWORD, 10),
    category: adminCategory,
  });

  await em.flush();
});

afterAll(async () => {
  await orm.close(true);
});

describe('POST /api/login', () => {
  it('responde con un token cuando las credenciales son válidas', async () => {
    const response = await request(app)
      .post('/api/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

    // El controlador de producción responde 201 (creación de sesión/token),
    // no 200. Ver nota de discrepancia con la spec en el reporte.
    expect(response.status).toBe(201);
    expect(response.body.data.token).toEqual(expect.any(String));
    expect(response.body.data.token.length).toBeGreaterThan(0);
  });

  it('responde 401 cuando la contraseña es incorrecta', async () => {
    const response = await request(app)
      .post('/api/login')
      .send({ email: ADMIN_EMAIL, password: 'contraseña-incorrecta' });

    expect(response.status).toBe(401);
    expect(response.body).not.toHaveProperty('data');
  });
});

describe('GET /api/users/findAll (protegido, sólo admin)', () => {
  it('responde 401 cuando no se envía token', async () => {
    const response = await request(app).get('/api/users/findAll');

    expect(response.status).toBe(401);
    expect(response.body.message).toMatch(/token/i);
  });

  it('responde 200 con la lista de usuarios cuando el token es válido', async () => {
    const login = await request(app)
      .post('/api/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(login.status).toBe(201);

    const token = login.body.data.token as string;

    const response = await request(app)
      .get('/api/users/findAll')
      .set('Authorization', `Bearer ${token}`);

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.data)).toBe(true);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].email).toBe(ADMIN_EMAIL);
    // El password nunca debe salir en la respuesta.
    expect(response.body.data[0]).not.toHaveProperty('password');
  });
});
