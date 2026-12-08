import { MikroORM } from '@mikro-orm/core';
import { User } from '../../user/user.entities.js';
import { Category } from '../../category/category.entities.js';
import { Roles } from '../../constants/roles.js';
import { ADMIN_EMAIL, ADMIN_PASSWORD } from '../../config/env.js';
import bcrypt from 'bcryptjs';

const isProduction = process.env.NODE_ENV === 'production';

/**
 * Log informativo del seeding. En producción se silencia para no filtrar
 * detalles operativos; los warnings/errores sí se emiten siempre.
 */
function logInfo(message: string): void {
  if (!isProduction) {
    console.log(message);
  }
}

/**
 * Garantiza la infraestructura base de la base de datos, SIEMPRE y de forma
 * idempotente:
 *  1. Extensión `unaccent` (la búsqueda de canchas depende de ella).
 *  2. Categorías de usuario (user / business_owner / admin).
 *
 * No depende de que exista un admin ni de variables ADMIN_*.
 */
export async function ensureInfrastructure(orm: MikroORM): Promise<void> {
  const em = orm.em.fork();

  // 1. Extensión unaccent (idempotente). Un fallo por privilegios no debe
  // tumbar el arranque: sin ella la búsqueda puede degradarse, pero el resto
  // de la aplicación sigue siendo operativa.
  try {
    await em.getConnection().execute('CREATE EXTENSION IF NOT EXISTS unaccent;');
  } catch (error) {
    console.error('⚠️  No se pudo crear extensión unaccent. Verificar privilegios de DB.');
    console.error('   La búsqueda de canchas puede fallar sin esta extensión.');
  }

  // 2. Upsert de categorías (idempotente).
  const categories = [
    { usertype: Roles.USER, description: 'Usuario común' },
    { usertype: Roles.OWNER, description: 'Dueño de negocio' },
    { usertype: Roles.ADMIN, description: 'Administrador del sistema' },
  ];

  for (const cat of categories) {
    const existing = await em.findOne(Category, { usertype: cat.usertype });
    if (!existing) {
      const newCat = em.create(Category, cat);
      em.persist(newCat);
      logInfo(`✅ Categoría '${cat.usertype}' creada`);
    }
  }

  // Flush incondicional: las categorías deben persistir aunque no haya admin
  // configurado (en dev sin ADMIN_* el seed de admin se omite).
  await em.flush();
}

/**
 * Crea el administrador inicial si el par ADMIN_EMAIL/ADMIN_PASSWORD está
 * configurado. Es idempotente por email: si el admin ya existe, no hace nada.
 *
 * Requiere que `ensureInfrastructure()` se haya ejecutado antes (necesita la
 * categoría admin).
 */
export async function seedAdmin(orm: MikroORM): Promise<void> {
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    logInfo('ℹ️  ADMIN_EMAIL/ADMIN_PASSWORD no definidas, omitiendo seed de admin');
    return;
  }

  const em = orm.em.fork();

  // Idempotencia por el email normalizado (constraint user_email_unique).
  const existingAdmin = await em.findOne(
    User,
    { email: ADMIN_EMAIL },
    { populate: ['category'] }
  );

  if (existingAdmin) {
    logInfo(`ℹ️  Admin '${ADMIN_EMAIL}' ya existe, omitiendo creación`);
    return;
  }

  const adminCategory = await em.findOne(Category, { usertype: Roles.ADMIN });
  if (!adminCategory) {
    throw new Error(
      '❌ Categoría admin no encontrada. Asegurar que ensureInfrastructure() corrió primero.'
    );
  }

  const hashedPassword = await bcrypt.hash(ADMIN_PASSWORD, 10);
  const admin = em.create(User, {
    email: ADMIN_EMAIL,
    password: hashedPassword,
    name: 'Administrador',
    surname: 'Sistema',
    category: adminCategory,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await em.persistAndFlush(admin);
  logInfo(`✅ Admin '${ADMIN_EMAIL}' creado exitosamente`);
}
