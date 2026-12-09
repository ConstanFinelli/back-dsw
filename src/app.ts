// PRIMER import: carga .env y fija process.env.TZ antes de que se evalúe
// cualquier otro módulo (ORM, jobs, controladores) que use fechas.
import { ADMIN_EMAIL, ADMIN_PASSWORD, nodeEnv } from './config/env.js';

import express from 'express';
import {couponRouter} from './coupon/coupon.route.js'
import {localityRouter} from './locality/locality.route.js';
import {categoryRouter} from './category/category.route.js';
import { pitchRouter } from './pitch/pitch.route.js';
import { userRouter } from './user/user.route.js';
import { businessRouter } from './business/business.route.js';
import { reservationRouter } from './reservation/reservation.route.js';
import { loginRouter } from './user/login/login.route.js';
import { userCouponRouter } from './user_coupon/user_coupon.route.js';
import { paymentRouter } from './payment/payment.route.js';
import cors from "cors";
import helmet from 'helmet';

import orm from './shared/db/orm.js';
import { RequestContext } from '@mikro-orm/core';
import { authenticateWithCategories } from './middlewares/auth.middleware.js';
import { ensureInfrastructure, seedAdmin } from './shared/seed/seed.js';
import { initReminderJob } from './jobs/reminderJob.js';
import { initReservationExpiryJob } from './jobs/reservationExpiryJob.js';
import { initReservationReadyToPayJob } from './jobs/reservationReadyToPayJob.js';
import { initPaymentPendingExpiryJob } from './jobs/paymentPendingExpiryJob.js';
import { initCouponExpiryJob } from './jobs/couponExpiryJob.js';
import { notFoundHandler, globalErrorHandler } from './middlewares/errorHandler.middleware.js';

const app = express();

app.disable('x-powered-by');
const trustProxy = Number.parseInt(process.env.TRUST_PROXY ?? '', 10) || 0;
app.set('trust proxy', trustProxy);

if (nodeEnv !== 'production') {
    console.log(`[Timezone] TZ=${process.env.TZ}, Node timezone offset=${new Date().getTimezoneOffset()}`);
}

const port = Number.parseInt(process.env.PORT ?? '', 10) || 3000;
const corsOrigins = (process.env.CORS_ORIGIN ?? 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

app.use(express.json())
app.use(cors({
    origin: corsOrigins.includes('*') ? true : corsOrigins,
}));

// Headers de seguridad HTTP (X-Frame-Options, HSTS, nosniff, etc.).
app.use(helmet());

// Health check: no requiere autenticación y verifica conectividad con la base de datos.
app.get('/api/health', async (_req, res) => {
    try {
        await orm.em.getConnection().execute('select 1');
        res.status(200).json({
            status: 'ok',
            database: 'up',
            uptime: process.uptime(),
            timestamp: new Date().toISOString(),
        });
    } catch (error) {
        console.error('Health check falló:', error);
        res.status(503).json({
            status: 'error',
            database: 'down',
            timestamp: new Date().toISOString(),
        });
    }
});

app.use((req, res, next)=>{
    RequestContext.create(orm.em, next);
})


app.use('/api/category', categoryRouter);
app.use('/api/coupons', couponRouter);
app.use('/api/localities', localityRouter);
app.use('/api/pitchs', pitchRouter);
app.use('/api/users', userRouter);
app.use('/api/business', businessRouter);
app.use('/api/reservations', reservationRouter);
app.use('/api/login', loginRouter); // Login SIN protección
app.use('/api/user-coupons', userCouponRouter); // Gestión de cupones asignados a usuarios
app.use('/api/payments', paymentRouter);

// 404 handler (debe ir después de todos los routers)
app.use(notFoundHandler);

// Error handler global (debe ser el último middleware)
app.use(globalErrorHandler);

// Deja la base de datos lista (migraciones o sincronización) y levanta el servidor.
async function start() {
  try {
    console.log('Iniciando aplicación...');

    const useMigrations =
      process.env.NODE_ENV === 'production' || process.env.DB_USE_MIGRATIONS === 'true';

    if (useMigrations) {
      console.log('Aplicando migraciones de base de datos...');
      await orm.getMigrator().up();
    } else {
      console.log('Sincronizando esquema de base de datos (modo desarrollo)...');
      await orm.getSchemaGenerator().updateSchema();
    }

    // Infraestructura SIEMPRE (unaccent + categorías), idempotente. Debe
    // correr antes del admin para que la categoría admin exista.
    await ensureInfrastructure(orm);

    // Admin inicial solo si las credenciales están configuradas. Así se evita
    // buscar por un email undefined y se permite levantar la app sin admin.
    if (ADMIN_EMAIL && ADMIN_PASSWORD) {
      await seedAdmin(orm);
    } else {
      console.log('ℹ️  ADMIN_EMAIL/ADMIN_PASSWORD no definidas, omitiendo seed de admin');
    }

    // inicia el servidor
    app.listen(port, () => {
      console.log(`Server is running on port ${port}`);
      if (nodeEnv === 'production') {
        console.log('Migraciones aplicadas y base de datos lista');
      } else {
        console.log('Base de datos sincronizada y lista');
      }
      initReminderJob();
      initReservationExpiryJob();
      initReservationReadyToPayJob();
      initPaymentPendingExpiryJob();
      initCouponExpiryJob();
    });

  } catch (error) {
    console.error('Error al iniciar la aplicación:', error);
    process.exit(1);
  }
}


// Inicia la aplicación
start();
