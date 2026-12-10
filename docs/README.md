# Documentación de la API — Canchas DSW Backend

Referencia completa de los endpoints REST, autenticación, validaciones, modelos de datos y flujos de estado del backend.

---

## Tabla de Contenidos

- [Información General](#información-general)
- [Autenticación y Roles](#autenticación-y-roles)
- [Rate Limiting](#rate-limiting)
- [Formato de Respuestas y Errores](#formato-de-respuestas-y-errores)
- [Endpoints](#endpoints)
  - [Health Check](#health-check)
  - [Autenticación (`/api/login`)](#autenticación-apilogin)
  - [Usuarios (`/api/users`)](#usuarios-apiusers)
  - [Localidades (`/api/localities`)](#localidades-apilocalities)
  - [Categorías (`/api/category`)](#categorías-apicategory)
  - [Negocios (`/api/business`)](#negocios-apibusiness)
  - [Canchas (`/api/pitchs`)](#canchas-apipitchs)
  - [Reservas (`/api/reservations`)](#reservas-apireservations)
  - [Pagos (`/api/payments`)](#pagos-apipayments)
  - [Cupones (`/api/coupons`)](#cupones-apicoupons)
  - [Cupones de Usuario (`/api/user-coupons`)](#cupones-de-usuario-apiuser-coupons)
- [Máquinas de Estados](#máquinas-de-estados)
- [Tareas Programadas (Cron Jobs)](#tareas-programadas-cron-jobs)

---

## Información General

- **Base URL local:** `http://localhost:3000/api` (puerto configurable mediante `PORT`, por defecto `3000`).
- **Formato:** `application/json` (excepto alta y edición de canchas, que aceptan `multipart/form-data` para subir imágenes).
- **Zona horaria:** el servidor fija `TZ=UTC` para instantes y utiliza `BUSINESS_TZ` (por ejemplo, `America/Argentina/Buenos_Aires`) para validar fechas y horarios de turnos de negocio.
- **CORS:** configurado mediante `CORS_ORIGIN` (por defecto `http://localhost:5173`).

---

## Autenticación y Roles

La API utiliza **JWT** (`Bearer`). El token se obtiene en `POST /api/login` y debe enviarse en las rutas protegidas:

```http
Authorization: Bearer <token>
```

El payload del token incluye `{ id, email, category, name }` y expira según `JWT_EXPIRES_IN` (por defecto `1h`).

### Roles disponibles (`Category.usertype`)

| Rol | Descripción |
|---|---|
| `user` | Cliente estándar. Puede buscar canchas, reservar, pagar, calificar y gestionar su perfil/cupones. |
| `business_owner` | Dueño de negocio. Se asigna automáticamente cuando un `admin` activa su negocio (`PUT /api/business/activate/:id`). Gestiona sus negocios, canchas y reservas. |
| `admin` | Administrador del sistema. Acceso total al CRUD del sistema, activación de negocios y gestión de cupones/categorías/localidades. |

---

## Rate Limiting

Los límites por IP/usuario aplican en todos los entornos salvo `NODE_ENV=test`:

| Endpoint | Límite | Ventana | Criterio |
|---|---|---|---|
| `POST /api/login` | 10 intentos fallidos | 15 minutos | Por IP (`skipSuccessfulRequests: true`) |
| `POST /api/users/register` | 5 registros | 1 hora | Por IP |
| `GET /api/payments/check/:reservationId` | 120 consultas | 1 minuto | Por clave `${userId}_${reservationId}` |

Cuando se excede el límite, la API responde `429 Too Many Requests` con `{ "error": "..." }`.

---

## Formato de Respuestas y Errores

- Las respuestas exitosas suelen envolver el recurso en `{ "data": ... }` y opcionalmente un campo `"message"`.
- Errores frecuentes:
  - `400 Bad Request`: error de validación de esquema (`{ "errors": [...] }` de `express-validator`) o regla de dominio (`{ "error": "..." }` / `{ "message": "..." }`).
  - `401 Unauthorized`: token ausente (`"Access token is missing"`), inválido/expirado (`"Invalid or expired token"`) o credenciales incorrectas.
  - `403 Forbidden`: usuario autenticado sin rol o ownership suficiente.
  - `404 Not Found`: recurso inexistente.
  - `409 Conflict`: conflicto de unicidad (slot ya reservado, email duplicado, cupón de bienvenida activo duplicado, pago ya aprobado).
  - `500 Internal Server Error` / `502` / `503`: error interno, falla de MercadoPago o base de datos no disponible.

---

## Endpoints

### Health Check

#### `GET /api/health`
Verifica la disponibilidad del servicio y la conectividad con PostgreSQL (`SELECT 1`).

- **Acceso:** Público
- **Respuestas:**
  - `200 OK`:
    ```json
    {
      "status": "ok",
      "database": "up",
      "uptime": 123.45,
      "timestamp": "2026-12-08T18:30:00.000Z"
    }
    ```
  - `503 Service Unavailable`: `{ "status": "error", "database": "down", "timestamp": "..." }`

---

### Autenticación (`/api/login`)

#### `POST /api/login`
Autentica a un usuario y devuelve un JWT.

- **Acceso:** Público (Rate limit: 10 fallos / 15 min)
- **Body:**
  ```json
  {
    "email": "usuario@ejemplo.com",
    "password": "miPassword123"
  }
  ```
  > El email se normaliza automáticamente (ej. en Gmail se omiten puntos y sufijos `+tag`).
- **Respuestas:**
  - `200 OK`: `{ "data": { "token": "<jwt>" } }`
  - `400 Bad Request`: `{ "error": "Indicar mail y/o contraseña" }`
  - `401 Unauthorized`: `{ "message": "Contraseña incorrecta" }`
  - `404 Not Found`: `{ "message": "User not found" }`

---

### Usuarios (`/api/users`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `POST` | `/api/users/register` | Público | Registro público de cliente (`user`) |
| `GET` | `/api/users/me` | Autenticado (`user`, `business_owner`, `admin`) | Perfil del usuario autenticado |
| `PATCH` | `/api/users/me` | Autenticado (`user`, `business_owner`, `admin`) | Actualizar perfil propio |
| `POST` | `/api/users/change-password` | Autenticado (`user`, `business_owner`, `admin`) | Cambiar contraseña propia |
| `GET` | `/api/users/findAll` | `admin` | Listar todos los usuarios |
| `GET` | `/api/users/findOne/:id` | `admin` | Obtener un usuario por ID |
| `POST` | `/api/users/add` | `admin` | Crear usuario |
| `PUT` | `/api/users/update/:id` | `admin` | Actualizar usuario por ID |
| `DELETE` | `/api/users/delete/:id` | `admin` | Eliminar usuario por ID |
| `GET` | `/api/users/hasBusiness/:id` | `admin` | Consultar si el usuario posee negocio |

#### `POST /api/users/register`
Registra un nuevo usuario con categoría `user`. Si hay un cupón de bienvenida activo, lo asigna automáticamente y envía un correo de bienvenida de forma asíncrona.

- **Body:**
  ```json
  {
    "name": "Juan",
    "surname": "Pérez",
    "email": "juan@ejemplo.com",
    "password": "password123",
    "phoneNumber": "+5491112345678"
  }
  ```
  - `password`: mínimo 6 caracteres.
  - `phoneNumber`: opcional (`string`).
- **Respuestas:**
  - `201 Created`: `{ "message": "User created successfully", "data": { ...userSinPassword } }`
  - `400 Bad Request`: error de validación (ej. email en uso).
  - `409 Conflict`: `{ "message": "El email ya está registrado" }` (colisión concurrente).

#### `GET /api/users/me`
Devuelve los datos del usuario autenticado (sin `password`), incluyendo su `category`.
- **Respuesta `200 OK`:** `{ "data": { "id": 1, "name": "...", "surname": "...", "email": "...", "phoneNumber": "...", "category": { "id": 1, "description": "...", "usertype": "user" }, "createdAt": "...", "updatedAt": "..." } }`

#### `PATCH /api/users/me`
Actualiza los datos personales del usuario autenticado (`name`, `surname`, `email`, `phoneNumber`). No permite modificar `category` ni `password`.
- **Body (campos opcionales):** `{ "name"?, "surname"?, "email"?, "phoneNumber"? }`
- **Respuesta `200 OK`:** `{ "message": "User updated successfully", "data": { ...userSinPassword } }`

#### `POST /api/users/change-password`
- **Body:** `{ "currentPassword": "string", "newPassword": "string (min 6)" }`
- **Respuestas:** `200 OK` (`{ "message": "Contraseña actualizada" }`), `400 Bad Request`, `401 Unauthorized` (`{ "message": "Contraseña actual incorrecta" }`).

#### Endpoints administrativos (`/api/users/*`)
- `POST /api/users/add`: valida `UserSchema` (requiere `name`, `surname`, `email`, `password`, `category`, opcionales `categoryId`, `phoneNumber`), pero por seguridad fuerza la categoría `user`. Devuelve `201 Created`.
- `PUT /api/users/update/:id`: permite actualizar `name`, `surname`, `email` y `phoneNumber`. Devuelve `200 OK`.
- `GET /api/users/hasBusiness/:id`: devuelve `200 OK` con `{ "data": { "hasBusiness": true | false } }` o `404` si el usuario no existe.

---

### Localidades (`/api/localities`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/localities/getAll` | Público | Listar localidades |
| `GET` | `/api/localities/getOne/:id` | Público | Obtener una localidad por ID |
| `POST` | `/api/localities/add` | `admin` | Crear localidad |
| `PATCH` | `/api/localities/update/:id` | `admin` | Actualizar localidad |
| `DELETE` | `/api/localities/remove/:id` | `admin` | Eliminar localidad |

- **Body (`POST /add`, `PATCH /update/:id`):**
  ```json
  {
    "name": "Rosario",
    "province": "Santa Fe",
    "postal_code": "2000"
  }
  ```
  - `postal_code`: string alfanumérico requerido.
- **Respuestas:** `200 OK` / `201 Created` con `{ "data": Locality }` (`404` con `{ "message": "Locality not found" }` si no existe).

---

### Categorías (`/api/category`)

Todas las rutas requieren rol **`admin`**.

| Método | Ruta | Descripción |
|---|---|---|
| `GET` | `/api/category/getAll` | Listar categorías |
| `GET` | `/api/category/getOne/:id` | Obtener categoría por ID |
| `POST` | `/api/category/add` | Crear categoría |
| `PATCH` | `/api/category/update/:id` | Actualizar categoría |
| `DELETE` | `/api/category/remove/:id` | Eliminar categoría |

- **Body (`POST /add`, `PATCH /update/:id`):**
  ```json
  {
    "description": "Usuario común",
    "usertype": "user"
  }
  ```

---

### Negocios (`/api/business`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/business/findAll` | `user`, `business_owner`, `admin` | Listar negocios |
| `GET` | `/api/business/findOne/:id` | `user`, `business_owner`, `admin` | Obtener negocio por ID |
| `GET` | `/api/business/findInactive/` | `admin` | Listar negocios pendientes de activación |
| `GET` | `/api/business/findByOwnerId/:ownerId` | `business_owner`, `admin` | Buscar negocios por ID de dueño |
| `POST` | `/api/business/add` | `user`, `business_owner`, `admin` | Registrar un nuevo negocio (`active: false`) |
| `PUT` | `/api/business/update/:id` | `business_owner` (dueño), `admin` | Actualizar datos y horarios del negocio |
| `PUT` | `/api/business/activate/:id` | `admin` | Activar negocio y promover dueño a `business_owner` |
| `DELETE` | `/api/business/remove/:id` | `business_owner` (dueño), `admin` | Eliminar negocio |

#### Contrato de `schedule`
`schedule` debe ser un array de exactamente **7 objetos** sin días repetidos (`1` = Lunes ... `7` = Domingo):
- Día abierto: `open` y `close` en formato `HH:MM` (24h), distintos entre sí (admite cruce de medianoche, p. ej. `"08:00"` a `"02:00"`).
- Día cerrado: `open: null` y `close: null`.

#### `POST /api/business/add` y `PUT /api/business/update/:id`
- **Body:**
  ```json
  {
    "businessName": "Complejo Norte",
    "address": "Av. Pellegrini 1500",
    "locality": 1,
    "owner": 5,
    "reservationDepositPercentage": 0.3,
    "averageRating": 4.5,
    "schedule": [
      { "day": 1, "open": "08:00", "close": "23:00" },
      { "day": 2, "open": "08:00", "close": "23:00" },
      { "day": 3, "open": "08:00", "close": "23:00" },
      { "day": 4, "open": "08:00", "close": "23:00" },
      { "day": 5, "open": "08:00", "close": "23:00" },
      { "day": 6, "open": "09:00", "close": "01:00" },
      { "day": 7, "open": null, "close": null }
    ]
  }
  ```
  - `reservationDepositPercentage`: float entre `0.0` y `1.0` (ej. `0.3` = 30% de seña).
  - `averageRating`: opcional, float entre `0.0` y `5.0`.
  - `owner`: ID de usuario (opcional en updates).
  - `locality`: ID de localidad existente.
  - **Sólo en `POST`:** `owner` y `averageRating` se ignoran si vienen en el body.
    El servidor asigna `owner` = usuario autenticado y `averageRating` = `0`
    (autoregistro de negocio; luego un `admin` lo activa).

#### `PUT /api/business/activate/:id`
Marca `active = true`, registra `activatedAt` y, si el usuario dueño no tiene rol `admin`, lo promueve a `business_owner`.
- **Respuesta `200 OK`:** `{ "message": "Business activated successfully", "data": Business }`

---

### Canchas (`/api/pitchs`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/pitchs/getAll` | Público | Listar todas las canchas |
| `GET` | `/api/pitchs/getOne/:id` | Público | Obtener cancha por ID |
| `GET` | `/api/pitchs/getByBusiness/:businessId` | `user`, `business_owner`, `admin` | Listar canchas de un negocio |
| `GET` | `/api/pitchs/getAllFromActiveBusinesses` | Público | Buscar canchas de negocios activos con filtros y paginación |
| `POST` | `/api/pitchs/add` | `business_owner`, `admin` | Crear cancha (soporta imagen) |
| `PATCH` | `/api/pitchs/update/:id` | `business_owner` (dueño), `admin` | Actualizar cancha (soporta imagen) |
| `DELETE` | `/api/pitchs/remove/:id` | `business_owner` (dueño), `admin` | Eliminar cancha y su imagen en Cloudinary |

#### Valores permitidos
- `size`: `"5v5"`, `"7v7"`, `"11v11"`
- `groundType`: `"césped natural"`, `"césped sintético"`, `"cemento"`, `"arcilla"`

#### `GET /api/pitchs/getAllFromActiveBusinesses`
Filtra únicamente canchas cuyo negocio tenga `active = true`.

- **Query params opcionales:**
  - `q`: texto de búsqueda insensible a acentos (`unaccent`) sobre `size`, `groundType` y `businessName`.
  - `size`: `"5v5"` | `"7v7"` | `"11v11"`
  - `groundType`: tipo de superficie exacto.
  - `roof`: `true` | `false` (`1`/`0` también aceptados).
  - `priceMin` (alias: `minPrice`, `price_from`): precio mínimo.
  - `priceMax` (alias: `maxPrice`, `price_to`): precio máximo.
  - `ratingMin`: calificación mínima.
  - `businessId`: ID del negocio.
  - `sort`: `"price_asc"` | `"price_desc"`
  - `page`: página (default `1`).
  - `limit`: elementos por página (default `20`, máximo `100`).
- **Respuesta `200 OK`:**
  ```json
  {
    "data": [ /* Pitch[] con business populado */ ],
    "meta": {
      "total": 12,
      "page": 1,
      "limit": 20,
      "filters": { "size": "5v5" }
    }
  }
  ```

#### `POST /api/pitchs/add` y `PATCH /api/pitchs/update/:id`
Acepta `multipart/form-data` (campo de archivo `image`, solo imágenes hasta **5 MB**, subidas a Cloudinary).
- **Campos requeridos (validados por `PitchSchema`):**
  - `rating`: float entre `0.0` y `5.0`
  - `size`: `"5v5"` | `"7v7"` | `"11v11"`
  - `groundType`: `"césped natural"` | `"césped sintético"` | `"cemento"` | `"arcilla"`
  - `roof`: boolean
  - `price`: float `>= 0`
  - `business`: ID entero del negocio (`>= 1`)
  - `image`: archivo de imagen opcional (`multipart/form-data`)
- **Respuestas:** `201 Created` (`{ "data": Pitch }`) en alta; `200 OK` (`{ "data": Pitch, "message": "Pitch updated successfully" }`) en edición.

---

### Reservas (`/api/reservations`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/reservations/findAll` | `admin` | Listar todas las reservas |
| `GET` | `/api/reservations/findAllFromUser/:id` | `user`/`business_owner` (propio `:id`), `admin` | Listar reservas de un usuario |
| `GET` | `/api/reservations/findOne/:id` | `user` (dueño reserva), `business_owner` (dueño negocio), `admin` | Obtener una reserva por ID |
| `GET` | `/api/reservations/findByBusiness/:businessId` | `business_owner` (dueño), `admin` | Listar reservas de un negocio con filtros |
| `GET` | `/api/reservations/findOccupiedSlotsByPitch/:pitchId` | `user`, `business_owner`, `admin` | Obtener slots ocupados (desde hoy en adelante) |
| `POST` | `/api/reservations/add` | `user`, `business_owner`, `admin` | Crear reserva (hold de 10 min) |
| `PUT` | `/api/reservations/update/:id` | `business_owner` (dueño), `admin` | Actualizar reserva / transicionar estado |
| `PUT` | `/api/reservations/cancel/:id` | `user` (dueño), `business_owner` (dueño), `admin` | Cancelar reserva y pagos pendientes |
| `PUT` | `/api/reservations/confirm/:id` | `admin` | Confirmación manual (herramienta de testing) |
| `PUT` | `/api/reservations/rate/:id` | `user` / `business_owner` (dueño reserva), `admin` | Calificar cancha tras reserva completada |
| `DELETE` | `/api/reservations/remove/:id` | `user` (dueño), `business_owner` (dueño), `admin` | Eliminar reserva (solo sin pagos aprobados) |
| `POST` | `/api/reservations/trigger-reminders` | `admin` | Ejecutar manualmente job de recordatorios |
| `POST` | `/api/reservations/test-reminder/:id` | `admin` | Enviar recordatorio de prueba por email |

#### `POST /api/reservations/add`
Crea una reserva en estado `pendiente_pago` con un hold de **10 minutos** (`paymentExpiresAt`). Un cliente o dueño solo puede crear reservas para su propio `user` ID (únicamente `admin` puede reservar para terceros).

- **Validaciones de dominio:**
  - El negocio de la cancha debe estar activo (`Business.active === true`).
  - `ReservationDate` (`YYYY-MM-DD`) y `ReservationTime` (`HH:MM`) deben corresponder a una fecha/hora futura en `BUSINESS_TZ` y caer dentro del `schedule` del negocio.
  - El slot no debe estar ocupado por otra reserva activa (garantizado también a nivel PostgreSQL por el índice único parcial `idx_unique_reservation_slot`).
  - Si se envía `userCouponId`, valida vigencia, pertenencia y estado `active`, lo consume atómicamente y aplica el descuento congelado (`discountAtAssignment`) para calcular `originalAmount`, `totalAmount` y `depositAmount`. El descuento debe ser menor al 100%.
- **Body:**
  ```json
  {
    "user": 12,
    "pitch": 3,
    "ReservationDate": "2026-12-15",
    "ReservationTime": "19:00",
    "status": "pendiente_pago",
    "userCouponId": 7
  }
  ```
- **Respuestas:**
  - `201 Created`:
    ```json
    {
      "data": { /* Reservation serializada */ },
      "expiresAt": "2026-12-08T18:40:00.000Z"
    }
    ```
  - `400 Bad Request`: horario pasado, negocio cerrado/inactivo, cupón inválido o errores de schema.
  - `409 Conflict`: `{ "error": "The selected time slot is already booked for this pitch." }`

#### `GET /api/reservations/findByBusiness/:businessId`
- **Query params opcionales:**
  - `startDate`: `YYYY-MM-DD`
  - `endDate`: `YYYY-MM-DD`
  - `status`: estado o lista separada por comas (o parámetro repetido), p. ej. `status=confirmada,listo_pagar`
- **Respuestas:** `200 OK` (`{ "data": Reservation[] }`), `404 Not Found` si no hay coincidencias.

#### `GET /api/reservations/findOccupiedSlotsByPitch/:pitchId`
- **Respuesta `200 OK`:**
  ```json
  {
    "data": [
      { "ReservationDate": "2026-12-15", "ReservationTime": "19:00" }
    ]
  }
  ```

#### `PUT /api/reservations/update/:id`
Actualiza fecha/hora, cancha (solo `admin`, dentro del mismo negocio y sin cupón aplicado) o estado siguiendo la máquina de estados.
- No permite asignar estados gestionados por pago (`pendiente_pago`, `confirmada`, `listo_pagar`, `en curso`) ni `cancelada` (usar `/cancel/:id`).
- Mientras la reserva esté en `confirmada` o `en curso`, no se puede modificar fecha, hora, cancha ni usuario.
- `pitchRating` solo puede enviarse en la transición `en curso` → `completada`.

#### `PUT /api/reservations/cancel/:id`
Cancela reservas en estado `pendiente_pago`, `confirmada` o `listo_pagar`. Marca como `cancelled` todos los pagos `pending` asociados, invalida sus preferencias en MercadoPago y libera el cupón vinculado si corresponde.
- **Respuesta `200 OK`:** `{ "message": "Reservation canceled successfully", "data": Reservation, "cancelledPayments": 1 }`

#### `PUT /api/reservations/rate/:id`
Califica una reserva ya `completada` (una sola vez) y recalcula automáticamente `Pitch.rating` y `Business.averageRating`.
- **Body:** `{ "rating": 5 }` (entero entre `1` y `5`)
- **Respuesta `200 OK`:** objeto `Reservation` serializado directamente.

#### `DELETE /api/reservations/remove/:id`
Elimina la reserva si no posee pagos aprobados (`400 Bad Request` en caso contrario) y libera el cupón vinculado si no está en otra reserva activa.

---

### Pagos (`/api/payments`)

Integración con **MercadoPago Checkout Pro** mediante preferencias y polling. Solo pueden operar el usuario creador de la reserva (`user` o `business_owner` cuando reserva como cliente) o un `admin` (el dueño de la cancha no puede ver ni operar pagos de reservas ajenas).

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `POST` | `/api/payments/deposit/:reservationId` | `user` / `business_owner` (dueño reserva), `admin` | Crear/reutilizar preferencia de seña |
| `POST` | `/api/payments/balance/:reservationId` | `user` / `business_owner` (dueño reserva), `admin` | Crear/reutilizar preferencia de saldo restante |
| `GET` | `/api/payments/check/:reservationId` | `user` / `business_owner` (dueño reserva), `admin` | Consultar MP, reconciliar y transicionar reserva |
| `GET` | `/api/payments/status/:reservationId` | `user` / `business_owner` (dueño reserva), `admin` | Consultar estado local en DB (sin llamar a MP) |

#### `POST /api/payments/deposit/:reservationId`
Requiere reserva en estado `pendiente_pago` con hold vigente (`paymentExpiresAt` no vencido). Si ya existe un `Payment` `pending` con preferencia vigente en MP, la reutiliza (`200 OK`, `reused: true`).
- **Respuesta `201 Created` / `200 OK`:**
  ```json
  {
    "init_point": "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=...",
    "sandbox_init_point": "https://sandbox.mercadopago.com.ar/checkout/v1/redirect?pref_id=...",
    "preference_id": "123456789-...",
    "payment_id": 42,
    "reused": false
  }
  ```
- **Error `409 Conflict`:** si la seña ya fue abonada.

#### `POST /api/payments/balance/:reservationId`
Requiere reserva en estado `listo_pagar`. Calcula el saldo restante (`totalAmount - depositAmount`) y crea/reutiliza la preferencia en MercadoPago. Mismo formato de respuesta que `/deposit/:reservationId`.

#### `GET /api/payments/check/:reservationId`
Consulta la API de MercadoPago, valida monto (tolerancia ±1 centavo), moneda (`ARS`) y `external_reference` (`reservationId`), reconcilia el estado del `Payment` y transiciona la reserva de forma atómica e idempotente:
- Pago de seña aprobado (`pendiente_pago` → `confirmada`) y envío de email de confirmación.
- Pago de saldo aprobado (`listo_pagar` → `en curso`).
- Pago rechazado con hold expirado (`pendiente_pago` → `pago_rechazado`, liberando slot y cupón).
- Si la validación financiera falla, registra el pago en estado `conflict` sin mover la reserva.

- **Respuesta `200 OK` (compartida con `GET /api/payments/status/:reservationId`):**
  ```json
  {
    "data": {
      "reservation": {
        "id": 10,
        "status": "confirmada",
        "ReservationDate": "2026-12-15",
        "ReservationTime": "19:00",
        "pitchId": 3,
        "totalAmount": 20000,
        "depositAmount": 6000,
        "paymentExpiresAt": "2026-12-08T18:40:00.000Z"
      },
      "payments": [
        {
          "id": 42,
          "type": "deposit",
          "status": "approved",
          "amount": 6000,
          "currency": "ARS",
          "preferenceId": "...",
          "paymentId": "99887766",
          "statusDetail": "accredited",
          "paidAt": "2026-12-08T18:32:10.000Z",
          "createdAt": "2026-12-08T18:31:00.000Z",
          "updatedAt": "2026-12-08T18:32:12.000Z"
        }
      ]
    }
  }
  ```

---

### Cupones (`/api/coupons`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/coupons/getAll` | `business_owner`, `admin` | Listar cupones |
| `GET` | `/api/coupons/getOne/:id` | `business_owner`, `admin` | Obtener cupón por ID |
| `GET` | `/api/coupons/active-welcome` | `business_owner`, `admin` | Obtener template de bienvenida activo |
| `POST` | `/api/coupons/add` | `admin` | Crear cupón o template de bienvenida |
| `POST` | `/api/coupons/assign` | `admin` | Crear cupón y asignarlo atómicamente a un usuario |
| `PATCH` | `/api/coupons/update/:id` | `admin` | Actualizar cupón |
| `DELETE` | `/api/coupons/remove/:id` | `admin` | Eliminar cupón |

#### `POST /api/coupons/add`
- **Body:**
  ```json
  {
    "discount": 15,
    "expiringDate": "2026-12-31",
    "status": "activo",
    "isWelcome": true
  }
  ```
  - `discount`: número entre `0` y `100`.
  - `expiringDate`: fecha `YYYY-MM-DD` igual o posterior a hoy (en actualización solo puede extenderse, salvo si `status === "expirado"`).
  - `status`: `"activo"` | `"inactivo"` | `"expirado"`.
  - `isWelcome`: boolean opcional (`isTemplate` se sincroniza automáticamente con `isWelcome`). Solo puede existir un cupón de bienvenida activo a la vez (`409 Conflict` si ya hay uno).

#### `POST /api/coupons/assign`
Crea el cupón y su asignación `UserCoupon` (`status: "active"`, `discountAtAssignment` congelado) en una transacción atómica.
- **Body:** `{ "userId": 12, "discount": 20, "expiringDate": "2026-12-31", "status"?: "activo", "isWelcome"?: false }`
- **Respuesta `201 Created`:** `{ "data": UserCoupon }`

---

### Cupones de Usuario (`/api/user-coupons`)

| Método | Ruta | Acceso | Descripción |
|---|---|---|---|
| `GET` | `/api/user-coupons/getAll` | `admin` | Listar todas las asignaciones |
| `GET` | `/api/user-coupons/getOne/:id` | `user`/`business_owner` (propio), `admin` | Obtener asignación por ID |
| `GET` | `/api/user-coupons/user/:userId` | `user`/`business_owner` (propio), `admin` | Listar cupones de un usuario |
| `POST` | `/api/user-coupons/assign` | `admin` | Asignar un cupón existente a un usuario |
| `PATCH` | `/api/user-coupons/updateStatus/:id` | `admin` | Cambiar estado de una asignación |
| `DELETE` | `/api/user-coupons/remove/:id` | `admin` | Eliminar asignación |

#### `POST /api/user-coupons/assign`
Asigna un cupón **existente** (`status === "activo"` y no vencido) a un usuario.
- **Body:** `{ "userId": 12, "couponId": 3 }`
- **Respuestas:** `201 Created` (`{ "data": UserCoupon }`), `400 Bad Request` (inactivo/expirado), `404 Not Found` (usuario o cupón inexistente), `409 Conflict` (el usuario ya tiene asignado ese cupón).

#### `PATCH /api/user-coupons/updateStatus/:id`
- **Body:** `{ "status": "active" | "used" | "expired" }`
- Valida la máquina de estados y bloquea `used` → `active` si el cupón tiene reservas activas vinculadas.

---

## Máquinas de Estados

### Reservas (`Reservation.status`)

```text
pendiente_pago ──(seña aprobada)──► confirmada ──(ventana pre-turno / job)──► listo_pagar ──(saldo aprobado)──► en curso ──► completada
```

Transiciones válidas definidas en `src/reservation/reservationStateMachine.ts`:

| Estado actual | Transiciones permitidas |
|---|---|
| `pendiente_pago` | `confirmada`, `expirada`, `pago_rechazado`, `cancelada` |
| `confirmada` | `listo_pagar`, `en curso`, `cancelada`, `ausente` |
| `listo_pagar` | `en curso`, `cancelada`, `ausente` |
| `en curso` | `completada`, `ausente` |
| `completada`, `cancelada`, `ausente`, `expirada`, `pago_rechazado` | *(estados terminales, sin transiciones)* |

- **Estados que liberan el slot (`RELEASED_STATUSES`):** `cancelada`, `expirada`, `pago_rechazado`.
- **Estados terminales (`FINAL_STATUSES`):** `completada`, `cancelada`, `ausente`, `expirada`, `pago_rechazado`.

### Cupones de usuario (`UserCoupon.status`)

- `active` → `used` (al crear una reserva con `userCouponId`)
- `used` → `active` (al cancelar/expirar/rechazar/borrar la reserva, o reactivación manual sin reservas activas)
- `active` → `expired` (job de expiración o actualización manual)
- `expired` → `active` (reactivación manual por `admin`)

---

## Tareas Programadas (Cron Jobs)

Se inicializan automáticamente al arrancar el servidor en `src/app.ts`:

| Job | Frecuencia | Función |
|---|---|---|
| `reservationExpiryJob` | Cada 2 min (`*/2 * * * *`) + al inicio | Expira reservas `pendiente_pago` con `paymentExpiresAt` vencido y sin pagos `pending`/`approved`, liberando cupón y slot. |
| `reservationReadyToPayJob` | Cada 5 min (`*/5 * * * *`) + al inicio | Pasa reservas `confirmada` a `listo_pagar` dentro de `RESERVATION_READY_TO_PAY_HOURS` (default `1` h) antes del turno. |
| `paymentPendingExpiryJob` | Cada 5 min (`*/5 * * * *`) + al inicio | Cancela pagos `pending` con más de 1 hora de antigüedad tras verificar MercadoPago (si edad ≤ 24 h); si MP informa `approved`, reconcilia la reserva. |
| `reminderJob` | Cada 30 min (`*/30 * * * *`) | Envía recordatorios por email para reservas activas dentro de las próximas ~24 h reservadas con ≥ 24 h de anticipación. |
| `couponExpiryJob` | Cada 1 hora (`0 * * * *`) + al inicio | Marca como `expirado` los templates de bienvenida vencidos y sus `UserCoupon` activos asociados. |
