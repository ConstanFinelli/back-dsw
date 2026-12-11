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

El backend usa **26 variables**. Se dividen en **críticas** (validadas al arrancar: si faltan o son inválidas, el proceso no inicia) y **operativas** (necesarias solo para una funcionalidad puntual: el servidor arranca igual, pero esa función falla).

> Las validaciones críticas se ejecutan en `src/config/env.ts`, que es el primer import del entrypoint. La app aborta con `process.exit(1)` (o `throw`) antes de levantar el servidor.

### Variables CRÍTICAS (validadas al arrancar)

| Variable | Qué valida | Qué pasa si falta o es inválida |
|----------|-----------|--------------------------------|
| `NODE_ENV` | Debe ser exactamente `development`, `test` o `production`. | Falla al arrancar con `process.exit(1)` y mensaje explícito. |
| `DB_CLIENT_URL` | Connection string de PostgreSQL (o el set `DB_HOST`/`DB_PORT`/`DB_USER`/`DB_PASSWORD`/`DB_NAME`). | MikroORM no puede inicializar y el arranque aborta. |
| `DB_SSL` | En producción debe ser exactamente `"true"` (conexión cifrada). | Falla al arrancar: exige `DB_SSL=true`. |
| `JWT_SECRET` | Clave para firmar los JWT. En producción **rechaza el placeholder del `.env.example`** (`super-secret-jwt-key-cambiar-en-produccion-123456789`). | Falla al arrancar si falta o si usa el valor de ejemplo. |
| `CORS_ORIGIN` | Orígenes permitidos separados por coma. En producción **rechaza `localhost` y `127.0.0.1`**. | Falla al arrancar con `CORS_ORIGIN no puede ser localhost en producción`. |
| `FRONTEND_URL` | URL pública del frontend (usada en las `back_urls` de MercadoPago). En producción **rechaza `localhost` y exige HTTPS** (`https://`). | Falla al arrancar si es localhost o no empieza con `https://`. |
| `TRUST_PROXY` | Número de proxies de confianza delante del servidor. En producción exige un **entero ≥ 1**. | Falla al arrancar (`debe ser un entero ≥ 1`). |
| `ADMIN_EMAIL` | Email del administrador inicial. Debe venir junto con `ADMIN_PASSWORD` (si una está, la otra también). Se normaliza (Gmail: sin puntos ni `+tag`). | Falla al arrancar si falta en producción o si su par no está. |
| `ADMIN_PASSWORD` | Password del administrador inicial. **Mínimo 8 caracteres** y **rechaza placeholders** (`<CAMBIAR_EN_PRODUCCION>`, `cambiar-en-produccion-123`). | Falla al arrancar si falta, mide < 8 o usa un placeholder. |
| `BUSINESS_TZ` | Zona horaria IANA del negocio para cálculos de fecha calendario (ej. `America/Argentina/Buenos_Aires`). Se valida en **todos** los entornos. | Arranque aborta con `BUSINESS_TZ no está definida`. |

**¿Cuántos proxies configurar en `TRUST_PROXY`?**
- `0` → desarrollo local (sin proxy).
- `1` → Render, Railway o Heroku.
- `2` → Cloudflare + Render, o Nginx + Render.

El rate limiting usa la IP del cliente para contar intentos: si no confiás en el proxy correcto, todos los usuarios comparten la IP del proxy y se bloquean entre sí. No setees un valor mayor al número real de proxies (un atacante podría falsificar `X-Forwarded-For`). Ver [Configuración de Despliegue](#configuración-de-despliegue).

### Variables OPERATIVAS (sin validación de arranque)

El servidor inicia sin ellas, pero la funcionalidad asociada falla en tiempo de ejecución.

| Variable | Función | Qué pasa si falta |
|----------|---------|-------------------|
| `CLOUDINARY_CLOUD_NAME` | Cloud name de Cloudinary. | Los uploads de imágenes fallan. |
| `CLOUDINARY_API_KEY` | API key de Cloudinary. | Los uploads de imágenes fallan. |
| `CLOUDINARY_API_SECRET` | API secret de Cloudinary. | Los uploads de imágenes fallan. |
| `SMTP_HOST` | Host SMTP para envío de mails. | Sin configuración SMTP cae a **Ethereal** (cuenta de prueba): los mails no se entregan a destinatarios reales. |
| `SMTP_PORT` | Puerto SMTP. Default `465`. | Usa `465` / Ethereal. |
| `SMTP_SECURE` | `true` para TLS directo. Default `false` (pero `SMTP_PORT=465` fuerza `secure`). | Usa el default. |
| `SMTP_USER` | Usuario SMTP. | Cae a Ethereal; los mails no se entregan. |
| `SMTP_PASS` | Contraseña SMTP. | Cae a Ethereal; los mails no se entregan. |
| `MAIL_FROM` | Remitente de los mails. Default `no-reply@example.com`. | Usa el remitente por defecto. |
| `MERCADOPAGO_ACCESS_TOKEN` | Access token de la app de MercadoPago. | Los endpoints de pago responden **503** (`MERCADOPAGO_ACCESS_TOKEN no está configurado`). |

### Otras variables de configuración

| Variable | Default | Descripción |
|----------|---------|-------------|
| `PORT` | `3000` | Puerto HTTP del servidor (Render lo inyecta automáticamente). |
| `JWT_EXPIRES_IN` | `1h` | Expiración de los tokens JWT. Formato número + unidad (`30s`, `15m`, `1h`, `7d`). Un valor inválido aborta el arranque. |
| `TZ` | `UTC` | Zona horaria del proceso. El código la fuerza a `UTC`; debe coincidir. |
| `DB_USE_MIGRATIONS` | `false` | `true` aplica migraciones en vez de sincronizar el esquema. En producción se activa solo. |
| `RESERVATION_READY_TO_PAY_HOURS` | `1` | Horas antes del turno en que la reserva pasa a `listo_pagar`. |
| `DB_DEBUG` | `false` | `true` habilita el log SQL de MikroORM. |
| `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | — | Alternativa a `DB_CLIENT_URL` (variables separadas). |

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

En producción (`NODE_ENV=production`) el arranque ejecuta **5 validaciones estrictas** y no inicia si alguna falla (`process.exit(1)`):

1. **`JWT_SECRET` obligatoria** — se rechaza el placeholder del `.env.example` (`super-secret-jwt-key-cambiar-en-produccion-123456789`).
2. **`CORS_ORIGIN` obligatoria** — no puede contener `localhost` ni `127.0.0.1`.
3. **`FRONTEND_URL` obligatoria** — no puede ser `localhost` y debe empezar con `https://`.
4. **`TRUST_PROXY` obligatoria** — debe ser un entero ≥ `1` (`1` en Render, `2` con Cloudflare delante).
5. **`DB_SSL` obligatoria** — debe ser exactamente `"true"`.

Además, `ADMIN_EMAIL` y `ADMIN_PASSWORD` son obligatorias (password ≥ 8 caracteres, sin placeholders), y `NODE_ENV`, `BUSINESS_TZ` y `DB_CLIENT_URL` deben estar definidas en cualquier entorno. Ver [Variables de Entorno](#variables-de-entorno).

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

## Despliegue en Render

1. **Crear el servicio:** en [Render](https://render.com) → **New → Web Service**, conectar el repositorio y setear **Root Directory** en `backend/`. Runtime: **Node**.
2. **Build Command:**
   ```bash
   npm ci --include=dev && npm run build
   ```
   `--include=dev` es necesario porque TypeScript (y el resto de devDependencies) se usa para compilar.
3. **Start Command:**
   ```bash
   npm start
   ```
4. **Environment Variables:** cargar todas las variables. Primero las **críticas**:

   | Variable | Valor en Render |
   |----------|-----------------|
   | `NODE_ENV` | `production` |
   | `DB_CLIENT_URL` | Connection string de la DB (Neon, etc.) |
   | `DB_SSL` | `true` |
   | `JWT_SECRET` | Secreto propio (nunca el placeholder) |
   | `CORS_ORIGIN` | Dominio real del frontend (`https://tu-frontend.vercel.app`) |
   | `FRONTEND_URL` | Dominio real del frontend, con `https://` y sin barra final |
   | `TRUST_PROXY` | `1` (`2` si hay Cloudflare delante) |
   | `ADMIN_EMAIL` | Email del admin inicial |
   | `ADMIN_PASSWORD` | Password del admin (≥ 8 caracteres) |
   | `BUSINESS_TZ` | `America/Argentina/Buenos_Aires` |

   Luego las **operativas** (necesarias para funcionalidad completa):

   | Variable | Valor |
   |----------|-------|
   | `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_API_KEY` / `CLOUDINARY_API_SECRET` | Credenciales de Cloudinary |
   | `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `MAIL_FROM` | Credenciales SMTP (si faltan, cae a Ethereal) |
   | `MERCADOPAGO_ACCESS_TOKEN` | Token de producción de MercadoPago (si falta, pagos → 503) |

   > `PORT` lo inyecta Render automáticamente; no hace falta definirlo.

5. **Deploy** y verificar el estado con:
   ```bash
   curl https://<tu-servicio>.onrender.com/api/health
   ```
   Debe responder `200` con el estado de la conexión a la base de datos. Si el servicio no arranca, revisar los logs: las validaciones de `env.ts` imprimen qué variable crítica falta o es inválida.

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
