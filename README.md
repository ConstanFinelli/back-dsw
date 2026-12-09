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

## Variables de Entorno

| Variable | Requerida | Default | Descripción |
|----------|-----------|---------|-------------|
| `PORT` | No | `3000` | Puerto HTTP del servidor. |
| `DB_CLIENT_URL` | Sí* | — | Connection string de PostgreSQL. Alternativa: `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`. |
| `DB_SSL` | No | `false` | `true` para servidores que exigen SSL (Neon). |
| `DB_USE_MIGRATIONS` | No | `false` | `true` aplica migraciones en vez de sincronizar el esquema. En producción se activa solo. |
| `JWT_SECRET` | Sí | — | Clave para firmar los tokens JWT. |
| `JWT_EXPIRES_IN` | No | `1h` | Tiempo de expiración de los tokens JWT. Formato: número + unidad (s/m/h/d). Ejemplos válidos: `30s`, `15m`, `1h`, `7d`. |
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
| `TRUST_PROXY` | No | `0` | Número de proxies de confianza delante del servidor. Cuando tu app está detrás de un proxy (Render, Cloudflare, Nginx), todas las peticiones llegan con la IP del proxy, no la IP real del cliente. Esta variable le dice a Express cuántos proxies confiar para leer la IP real del header `X-Forwarded-For`. **Valores:** `0` = desarrollo local (sin proxy), `1` = Render/Railway/Heroku, `2` = Cloudflare+Render o Nginx+Render. **Importante:** El rate limiting usa la IP del cliente para contar intentos. Si no confiás en el proxy correcto, todos los usuarios comparten la misma IP y se bloquean entre sí. No setees un valor mayor al número real de proxies (un atacante podría falsificar el header). |
| `NODE_ENV` | **Sí** | — | Entorno de ejecución — `development`, `test` o `production`. |
| `RESERVATION_READY_TO_PAY_HOURS` | No | `1` | Horas antes del turno en que la reserva pasa a `listo_pagar`. |
| `DB_DEBUG` | No | `false` | `true` habilita el log SQL de MikroORM. |
| `ADMIN_EMAIL` | Sí en producción | — | Email del administrador inicial. Se normaliza automáticamente (Gmail: sin puntos ni `+tag`). |
| `ADMIN_PASSWORD` | Sí en producción | — | Password del administrador inicial (mínimo 8 caracteres). |

\* Requerida salvo que se usen las variables `DB_*` separadas.

### NODE_ENV (OBLIGATORIO)

Define el entorno de ejecución de la aplicación. **Debe estar definido** antes de iniciar el servidor.

**Valores válidos:**
- `development`: Entorno local de desarrollo.
- `test`: Entorno de pruebas. Desactiva rate limiting.
- `production`: Entorno de producción.

**Comportamiento:**
- Si no está definido: la aplicación falla al iniciar con mensaje claro
- Si tiene un valor inválido: la aplicación falla al iniciar con mensaje claro

**Ejemplo de uso:**
```bash
# Desarrollo
NODE_ENV=development npm run dev

# Producción
NODE_ENV=production npm start
```

**Importante:** Esta variable afecta el comportamiento de rate limiting (desactivado en test) y validaciones de seguridad.

**Nota para despliegue:** Si tu hosting (Render, Railway, etc.) no define NODE_ENV automáticamente, debes configurarlo manualmente en las variables de entorno del panel de control.

## Desarrollo local

1. Copiar el archivo de ejemplo:
   ```bash
   cp .env.example .env
   ```

2. Editar `.env` con valores de desarrollo:
   ```bash
   # Admin inicial (opcional en desarrollo)
   ADMIN_EMAIL=dev@example.com
   ADMIN_PASSWORD=dev123456
   ```

3. Instalar dependencias y correr:
   ```bash
   npm install
   npm run dev
   ```

Si no se definen `ADMIN_EMAIL`/`ADMIN_PASSWORD`, la aplicación arrancará igual pero no creará un usuario administrador. Las categorías y la extensión `unaccent` se crearán automáticamente.

## Variables obligatorias en producción

En producción (`NODE_ENV=production`), las siguientes variables son **obligatorias**:

- `ADMIN_EMAIL`: Email del administrador inicial.
- `ADMIN_PASSWORD`: Password del administrador inicial (mínimo 8 caracteres).

Si faltan, la aplicación fallará al arrancar con `process.exit(1)`.

**⚠️  Importante:**
- No usar el valor de ejemplo (`<CAMBIAR_EN_PRODUCCION>`) en producción.
- Cambiar `ADMIN_PASSWORD` en `.env` después del primer seed **no** actualiza la password del admin existente.
- Si la base de datos ya tiene el admin legacy (`admin@sistema.com`), debe rotarse manualmente antes de desplegar.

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

## Configuración de Despliegue

### Trust Proxy (Importante para Rate Limiting)

Si desplegás tu backend detrás de un proxy (Render, Cloudflare, Nginx, etc.), necesitás configurar `TRUST_PROXY` correctamente para que el rate limiting funcione.

**¿Qué es un proxy?**
Cuando tu app está detrás de un proxy, todas las peticiones llegan con la IP del proxy, no la IP real del cliente. El proxy agrega un header `X-Forwarded-For` con la IP real.

**¿Por qué importa?**
El rate limiting usa la IP del cliente para contar intentos. Si no confiás en el proxy correcto, todos los usuarios comparten la misma IP (la del proxy) y se bloquean entre sí.

**¿Cómo configurar?**
```bash
# Desarrollo local (sin proxy)
TRUST_PROXY=0

# Deploy en Render (un proxy)
TRUST_PROXY=1

# Cloudflare + Render (dos proxies en cadena)
TRUST_PROXY=2
```

**⚠️ Cuidado:** No setees un valor mayor al número real de proxies. Un atacante podría falsificar el header `X-Forwarded-For` y evadir el rate limit.

**¿Cómo sé cuántos proxies tengo?**
- Desarrollo local: `0`
- Render/Railway/Heroku: `1`
- Cloudflare + Render: `2`
- Nginx + Render: `2`

**Ejemplo práctico:**

```
Caso: Despliegue en Render (1 proxy)

  Internet → Usuario A (IP: 200.10.1.1) → Render Proxy → Tu Backend
             Usuario B (IP: 190.20.2.2) → Render Proxy → Tu Backend

❌ SIN TRUST_PROXY (o TRUST_PROXY=0):
   - Express ve todas las peticiones con IP del Render Proxy
   - Usuario A y B comparten la misma IP en el rate limiter
   - Si A falla 10 logins, B también queda bloqueado

✅ CON TRUST_PROXY=1:
   - Express lee X-Forwarded-For y obtiene la IP real
   - Cada usuario tiene su propio contador
   - Solo A queda bloqueado (B puede seguir intentando)
```

## Documentación

- [Documentación general](./docs/README.md)
- [Especificación OpenAPI](./docs/api/)

## Licencia

ISC
