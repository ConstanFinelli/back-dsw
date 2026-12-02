# Canchas DSW — Backend

> API REST para gestión de reservas de canchas de fútbol con pagos vía MercadoPago.

## Equipo

| Integrante | GitHub | Legajo |
|------------|--------|--------|
| Finelli, Constantino | [@ConstanFinelli](https://github.com/ConstanFinelli) | 52242 |
| Lier, Lautaro | [@LautaroLier](https://github.com/LautaroLier) | 51499 |
| Acosta, Luciano | [@lucianoacosta23](https://github.com/lucianoacosta23) | 50850 |

## Stack

Node.js · TypeScript · Express 5 · MikroORM · PostgreSQL 16 · JWT · MercadoPago · Cloudinary · Nodemailer

## Inicio Rápido

1. Clonar el repositorio e ingresar a `backend/`.
2. Instalar dependencias:
   ```bash
   npm install
   ```
3. Crear el archivo de entorno y completar las variables:
   ```bash
   cp .env.example .env
   ```
4. Levantar PostgreSQL (desde la raíz del monorepo):
   ```bash
   docker compose up -d
   ```
5. Compilar y arrancar en modo desarrollo:
   ```bash
   npm run build && npm run dev
   ```

El servidor queda disponible en [http://localhost:3000](http://localhost:3000).

## Credenciales por Defecto

```
admin@sistema.com / admin123
```

> Solo para desarrollo. Cambiar la contraseña antes de desplegar.

## Variables de Entorno

| Variable | Requerida | Default | Descripción |
|----------|-----------|---------|-------------|
| `PORT` | No | `3000` | Puerto HTTP del servidor. |
| `DB_CLIENT_URL` | Sí* | — | Connection string de PostgreSQL. Alternativa: `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`. |
| `DB_SSL` | No | `false` | `true` para servidores que exigen SSL (Neon). |
| `DB_USE_MIGRATIONS` | No | `false` | `true` aplica migraciones en vez de sincronizar el esquema. En producción se activa solo. |
| `JWT_SECRET` | Sí | — | Clave para firmar los tokens JWT. |
| `CLOUDINARY_CLOUD_NAME` | Sí | — | Cloud name de Cloudinary. |
| `CLOUDINARY_API_KEY` | Sí | — | API key de Cloudinary. |
| `CLOUDINARY_API_SECRET` | Sí | — | API secret de Cloudinary. |
| `SMTP_HOST` | Sí | — | Host SMTP para envío de mails. |
| `SMTP_PORT` | No | `2525` | Puerto SMTP. |
| `SMTP_SECURE` | No | `false` | `true` para TLS directo (puerto 465). |
| `SMTP_USER` | Sí | — | Usuario SMTP. |
| `SMTP_PASS` | Sí | — | Contraseña SMTP. |
| `MAIL_FROM` | No | `no-reply@example.com` | Remitente de los mails. |
| `MERCADOPAGO_ACCESS_TOKEN` | Sí | — | Access token de la aplicación de MercadoPago. |
| `FRONTEND_URL` | Sí | `http://localhost:5173` | URL pública del frontend; se usa en las `back_urls` de MercadoPago. Sin barra final. |
| `BUSINESS_TZ` | Sí | — | Zona horaria del negocio para cálculos de fecha calendario. Si falta, el arranque falla. |
| `TZ` | No | `UTC` | Zona horaria del proceso. Debe ser `UTC`. |
| `CORS_ORIGIN` | No | `http://localhost:5173` | Orígenes permitidos separados por coma. `*` permite todos. |
| `NODE_ENV` | No | `development` | `development` o `production`. |
| `RESERVATION_READY_TO_PAY_HOURS` | No | `1` | Horas antes del turno en que la reserva pasa a `listo_pagar`. |
| `DB_DEBUG` | No | `false` | `true` habilita el log SQL de MikroORM. |

\* Requerida salvo que se usen las variables `DB_*` separadas.

## Scripts

| Script | Descripción |
|--------|-------------|
| `npm run build` | Compila TypeScript a `dist/`. |
| `npm start` | Inicia el build compilado (`dist/app.js`). |
| `npm run dev` | Modo desarrollo con watch (compila y reinicia). |
| `npm run migration:create` | Genera una migración a partir de las entidades. |
| `npm run migration:up` | Aplica las migraciones pendientes. |
| `npm run migration:down` | Revierte la última migración. |
| `npm run migration:list` | Lista las migraciones y su estado. |
| `npm run migration:pending` | Lista las migraciones pendientes. |

## Estructura del Proyecto

```
backend/
├── src/
│   ├── business/          # Gestión de negocios
│   ├── category/          # Categorías de usuarios
│   ├── config/            # Configuración (env)
│   ├── constants/         # Constantes (roles)
│   ├── coupon/            # Sistema de cupones
│   ├── jobs/              # Tareas programadas (cron)
│   ├── locality/          # Localidades
│   ├── middlewares/       # Auth, validación, upload
│   ├── migrations/        # Migraciones MikroORM
│   ├── payment/           # Pagos MercadoPago
│   ├── pitch/             # Canchas
│   ├── reservation/       # Reservas
│   ├── services/          # Servicios (mail, imágenes)
│   ├── shared/            # DB config, seed, utils
│   ├── user/              # Usuarios + login
│   ├── user_coupon/       # Relación usuarios-cupones
│   └── app.ts             # Punto de entrada
├── docs/                  # Documentación
│   ├── api/               # OpenAPI spec + HTML
│   └── README.md
├── requestFiles/          # Pruebas manuales de API
├── .env.example
├── package.json
└── tsconfig.json
```

## API Overview

| Dominio | Prefijo | Descripción |
|---------|---------|-------------|
| Auth | `/api/login` | Login público |
| Usuarios | `/api/users` | CRUD usuarios |
| Negocios | `/api/business` | CRUD + activación admin |
| Canchas | `/api/pitchs` | CRUD + búsqueda con filtros |
| Reservas | `/api/reservations` | CRUD + cancel/confirm/rate |
| Pagos | `/api/payments` | Seña + saldo vía MercadoPago |
| Cupones | `/api/coupons`, `/api/user-coupons` | CRUD + asignación |
| Categorías | `/api/category` | CRUD |
| Localidades | `/api/localities` | CRUD |
| Health | `/api/health` | Estado del servicio + DB |

📄 [Documentación completa de la API →](./docs/api/)

## Autenticación

JWT con tres roles: `user`, `business_owner` y `admin`. El token se obtiene en `POST /api/login` y se envía en cada request protegida mediante:

```
Authorization: Bearer <token>
```

## Base de Datos

PostgreSQL 16, local vía Docker Compose o serverless con Neon. MikroORM con Data Mapper y migraciones versionadas. En desarrollo el arranque sincroniza el esquema; en producción (o con `DB_USE_MIGRATIONS=true`) aplica las migraciones pendientes.

## Flujos de Dominio

**Reservas:**

```
pendiente_pago → confirmada → listo_pagar → en curso → completada/ausente
```

La cancelación es posible desde `pendiente_pago` o `confirmada`.

**Pagos:**
- Seña (porcentaje definido por el negocio) al reservar.
- Resto antes de jugar.
- Ambos vía MercadoPago Checkout Pro con polling.
- Expiración automática de pagos pendientes (10 min).

**Cupones:**
- Cupón de bienvenida automático al registrarse.
- Asignación manual por admin.
- Descuento congelado al momento de uso.
- Expiración automática.

## Jobs Programados

- Recordatorio de reservas (≈24 h antes del turno).
- Expiración de reservas no pagadas (hold de 10 min).
- Paso de reservas a `listo_pagar` (`RESERVATION_READY_TO_PAY_HOURS` horas antes).
- Expiración de pagos pendientes abandonados (1 h).
- Expiración de cupones no usados.

## Troubleshooting

- **`BUSINESS_TZ` faltante:** el arranque falla con un error explícito. Definirla en `.env`.
- **Error de conexión a la DB:** verificar `DB_CLIENT_URL` y `DB_SSL` (`true` para Neon).
- **CORS:** configurar `CORS_ORIGIN` con los orígenes del frontend, separados por coma.
- **MercadoPago:** verificar `MERCADOPAGO_ACCESS_TOKEN` y `FRONTEND_URL`.
- **Extensión `unaccent`:** el seed la instala automáticamente; no requiere pasos manuales.

## Documentación

- [Documentación general](./docs/README.md)
- [Especificación OpenAPI](./docs/api/)

## Licencia

ISC
