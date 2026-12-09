import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import express from 'express';
import type { Express } from 'express';
import { RequestContext } from '@mikro-orm/core';
import { orm } from '../../src/shared/db/orm.js';
import { User } from '../../src/user/user.entities.js';
import { Category } from '../../src/category/category.entities.js';
import { Locality } from '../../src/locality/locality.entities.js';
import { Business } from '../../src/business/business.entities.js';
import { Roles } from '../../src/constants/roles.js';
import { businessRouter } from '../../src/business/business.route.js';
import { pitchRouter } from '../../src/pitch/pitch.route.js';
import { createToken } from '../../src/middlewares/auth.middleware.js';

/**
 * Autorización de alta de negocios y canchas.
 *
 * Cubre:
 * - POST /api/business/add: autoregistro abierto a `user`, `business_owner` y
 *   `admin`; `owner` y `averageRating` se derivan en el servidor (no se aceptan
 *   del body).
 * - POST /api/pitchs/add: sólo el dueño del negocio (o un `admin`) puede crear
 *   canchas en él.
 */

function createTestApp(): Express {
  const app = express();
  app.use(express.json());
  app.use((_req, _res, next) => {
    RequestContext.create(orm.em, next);
  });
  app.use('/api/business', businessRouter);
  app.use('/api/pitchs', pitchRouter);
  return app;
}

const app = createTestApp();

const closedWeek = [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, open: null, close: null }));

let regularToken: string;
let ownerAToken: string;
let ownerCToken: string;
let adminToken: string;

let ownerAId: number;
let regularId: number;
let ownerBId: number;
let ownerCId: number;
let localityId: number;
let businessAId: number;
let businessBId: number;

beforeAll(async () => {
  await orm.getSchemaGenerator().refreshDatabase();

  const em = orm.em.fork();

  const userCategory = em.create(Category, { description: 'Usuario', usertype: Roles.USER });
  const ownerCategory = em.create(Category, { description: 'Dueño', usertype: Roles.OWNER });
  const adminCategory = em.create(Category, { description: 'Administrador', usertype: Roles.ADMIN });

  const locality = em.create(Locality, {
    name: 'Rosario',
    province: 'Santa Fe',
    postal_code: '2000',
  });

  const regular = em.create(User, {
    name: 'Regular',
    surname: 'User',
    email: 'authz.regular@example.com',
    password: 'x',
    category: userCategory,
  });
  const ownerA = em.create(User, {
    name: 'Owner',
    surname: 'A',
    email: 'authz.owner.a@example.com',
    password: 'x',
    category: ownerCategory,
  });
  const ownerB = em.create(User, {
    name: 'Owner',
    surname: 'B',
    email: 'authz.owner.b@example.com',
    password: 'x',
    category: ownerCategory,
  });
  const ownerC = em.create(User, {
    name: 'Owner',
    surname: 'C',
    email: 'authz.owner.c@example.com',
    password: 'x',
    category: ownerCategory,
  });
  const admin = em.create(User, {
    name: 'Admin',
    surname: 'User',
    email: 'authz.admin@example.com',
    password: 'x',
    category: adminCategory,
  });

  const businessA = em.create(Business, {
    owner: ownerA,
    locality,
    businessName: 'Complejo A',
    address: 'Calle A 100',
    averageRating: 0,
    reservationDepositPercentage: 0.3,
    schedule: closedWeek,
  });
  const businessB = em.create(Business, {
    owner: ownerB,
    locality,
    businessName: 'Complejo B',
    address: 'Calle B 200',
    averageRating: 2,
    reservationDepositPercentage: 0.3,
    schedule: closedWeek,
  });

  await em.flush();

  regularToken = createToken(regular);
  ownerAToken = createToken(ownerA);
  ownerCToken = createToken(ownerC);
  adminToken = createToken(admin);

  ownerAId = Number(ownerA.id);
  regularId = Number(regular.id);
  ownerBId = Number(ownerB.id);
  ownerCId = Number(ownerC.id);
  localityId = Number(locality.id);
  businessAId = Number(businessA.id);
  businessBId = Number(businessB.id);
});

afterAll(async () => {
  await orm.close(true);
});

function validBusinessPayload(overrides: Record<string, unknown> = {}) {
  return {
    businessName: 'Nuevo Complejo',
    address: 'Av. Siempre Viva 742',
    locality: localityId,
    reservationDepositPercentage: 0.25,
    schedule: closedWeek,
    ...overrides,
  };
}

function pitchRequest(token: string, businessId: number) {
  return request(app)
    .post('/api/pitchs/add')
    .set('Authorization', `Bearer ${token}`)
    .field('rating', '4')
    .field('size', '5v5')
    .field('groundType', 'césped sintético')
    .field('roof', 'true')
    .field('price', '5000')
    .field('business', String(businessId));
}

describe('POST /api/business/add', () => {
  it('permite a un usuario con rol user autoregistrar un negocio (201)', async () => {
    const response = await request(app)
      .post('/api/business/add')
      .set('Authorization', `Bearer ${regularToken}`)
      .send(validBusinessPayload({ businessName: 'Negocio Autoregistrado' }));

    expect(response.status).toBe(201);

    const persisted = await orm.em
      .fork()
      .findOne(Business, { businessName: 'Negocio Autoregistrado' }, { populate: ['owner'] });

    expect(persisted).toBeTruthy();
    expect(Number(persisted!.owner.id)).toBe(regularId);
    expect(Number(persisted!.averageRating)).toBe(0);
  });

  it('fuerza owner al usuario autenticado e inicializa averageRating en 0', async () => {
    const response = await request(app)
      .post('/api/business/add')
      .set('Authorization', `Bearer ${ownerCToken}`)
      .send(
        validBusinessPayload({
          businessName: 'Negocio Spoofeado',
          owner: ownerBId,
          averageRating: 5,
        })
      );

    expect(response.status).toBe(201);

    const persisted = await orm.em
      .fork()
      .findOne(Business, { businessName: 'Negocio Spoofeado' }, { populate: ['owner'] });

    expect(persisted).toBeTruthy();
    expect(Number(persisted!.owner.id)).toBe(ownerCId);
    expect(Number(persisted!.averageRating)).toBe(0);
  });
});

describe('POST /api/pitchs/add', () => {
  it('rechaza con 403 una cancha en un negocio de otro owner', async () => {
    const response = await pitchRequest(ownerAToken, businessBId);

    expect(response.status).toBe(403);
    expect(response.body.error).toMatch(/permiso/i);
  });

  it('permite crear una cancha en un negocio propio', async () => {
    const response = await pitchRequest(ownerAToken, businessAId);

    expect(response.status).toBe(201);
    expect(response.body.data).toBeTruthy();
  });

  it('permite a un admin crear canchas en cualquier negocio', async () => {
    const response = await pitchRequest(adminToken, businessBId);

    expect(response.status).toBe(201);
  });
});
