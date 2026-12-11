# dóndecomo · API

API REST en Express con MongoDB Atlas para las apps web de clientes, negocios y administración.

## Configuración

```powershell
cd api
Copy-Item .env.example .env
```

Completa en `.env`:

- `MONGODB_URI`: cadena de conexión de MongoDB Atlas.
- `MONGODB_DB`: nombre de la base de datos.
- `JWT_SECRET`: clave larga y privada.
- `CLIENT_ORIGIN`, `BUSINESS_ORIGIN`, `ADMIN_ORIGIN`: orígenes permitidos.
- `PUBLIC_CLIENT_URL` (opcional): URL pública usada por el QR y el enlace de verificación de premios. Si no se indica, se usa el primer valor de `CLIENT_ORIGIN`.
- `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`: cuenta administradora inicial.
- `MONGODB_DNS_SERVERS` (opcional): servidores DNS para reintentar la resolución SRV de Atlas si el sistema falla.
- `TRUST_PROXY` (opcional): cantidad de proxies delante de la API. Por defecto `1`.
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`: credenciales de Cloudflare R2. Si están vacías, las imágenes se guardan como base64 en MongoDB.
- `R2_BUCKET`: nombre del bucket. Por defecto `comidastop-media`.
- `R2_PUBLIC_BASE_URL`: dominio público del bucket. Por defecto `https://media.comidastop.app`.
- `R2_FOLDER` (opcional): carpeta base dentro del bucket. Por defecto `comidastop`.
- `R2_ENDPOINT` (opcional): endpoint S3 si no se deriva del `R2_ACCOUNT_ID`.

## Imágenes

Con R2 configurado, la API genera y sube dos versiones WebP por imagen:

- Plato: `detalle` (1200 px) y `card` (480 px).
- Negocio: `portada-detalle` (1200 px), `portada-card` (800 px) y `logo` (300 px).

Las versiones se procesan con `sharp` antes de subirlas a R2. Las claves incluyen un hash del contenido para que el CDN no sirva una imagen vieja después de un reemplazo. Los listados públicos devuelven las URLs de cards y el detalle devuelve la URL grande. Las imágenes antiguas en base64 se siguen mostrando hasta migrarlas.

En Cloudflare configura el bucket `comidastop-media` con el dominio `media.comidastop.app`, desactiva `r2.dev` y usa una regla de caché con `Cache Everything` para ese subdominio.

Para migrar las imágenes existentes:

```powershell
npm run migrate:images -- --dry-run
npm run migrate:images
```

El script conserva el base64 legado hasta que la subida termina correctamente.

## Instalar y preparar la base

```powershell
npm install
npm run bootstrap
```

`bootstrap` es **no destructivo**:

- Crea o actualiza las categorías base de la plataforma.
- Crea el administrador si no existe.
- Si el administrador ya existe, actualiza su nombre y estado, pero **no cambia su contraseña**.
- No crea negocios, productos, solicitudes ni calificaciones de ejemplo.
- Sincroniza los índices de MongoDB.

## Ejecutar

```powershell
npm run dev
```

La API queda en `http://localhost:4000/api`.

El endpoint `GET /api/health` informa el estado del servicio y de la conexión con MongoDB.

## Servicios principales

### Públicos

- `GET /categories`
- `GET /promotions`
- `GET /businesses`
- `GET /businesses/:slug`
- `POST /businesses/:slug/scan`
- `GET /businesses/:slug/scan?deviceId=...`
- `GET /products`
- `GET /products/:id`
- `GET /rankings/:categoryKey`
- `GET /visit-codes/:code`
- `GET /recognitions/:slug/:period/:categoryKey`
- `GET /recognitions/:slug/:period/:categoryKey/image`
- `POST /ratings`
- `PATCH /ratings/:productId/comment`
- `GET /ratings/:productId`
- `POST /business-requests`

### Autenticación

- `POST /auth/login`
- `GET /auth/me`

### Negocios

Requieren token de negocio aprobado.

- `GET /business/me`
- `PUT /business/me`
- `PATCH /business/me/status`
- `GET /business/me/visit-codes`
- `POST /business/me/visit-codes`
- `PATCH /business/me/visit-codes/:id`
- `GET /business/me/products`
- `POST /business/me/products`
- `PUT /business/me/products/:id`
- `DELETE /business/me/products/:id`
- `GET /business/me/metrics`

### Administración

Requieren token de administrador.

- `GET /admin/stats`
- `GET /admin/settings`
- `PATCH /admin/settings`
- `GET /admin/storage/status`
- `GET /admin/requests`
- `PATCH /admin/requests/:id`
- `GET /admin/businesses`
- `PATCH /admin/businesses/:id`
- `GET /admin/products`
- `GET /admin/users`
- `PATCH /admin/users/:id`
- `POST /admin/users/:id/reset-password`
- `GET /admin/categories`
- `PATCH /admin/categories/:key`
- `GET /admin/rankings`
- `POST /admin/rankings/publish`
- `DELETE /admin/ratings/:id`

El reset de contraseña acepta una contraseña manual de al menos 8 caracteres o, si se envía vacía, genera una automática y la devuelve una sola vez.

`GET /admin/businesses` incluye los datos del propietario, las fechas de registro y la solicitud aprobada asociada a cada negocio.

`PATCH /admin/businesses/:id` permite cambiar `hasPhysicalLocation`. Si es `true`, el negocio usa `validationMode: gps`; si es `false`, usa `validationMode: delivery_code` y se fuerza `hasDelivery: true`.

## Reglas de calificación

- El formulario de solicitud indica si el negocio tiene local físico. Al aprobarlo, un local físico valida por GPS; un negocio solo delivery valida por código de entrega.
- Antes de votar, el cliente debe validar su visita con GPS o con un código de entrega, según el modo configurado por el administrador para cada negocio.
- En el modo GPS, el cliente escanea el QR del local con la ubicación activada. El escaneo se valida contra la ubicación del negocio y solo se habilita si está dentro del radio configurado (15 metros por defecto, configurable desde `/admin/settings`).
- En el modo `delivery_code`, el negocio genera un código de entrega desde su panel y lo comparte por WhatsApp con el cliente. El cliente puede abrir el enlace recibido o ingresar el código manualmente desde `/escanear`; no se necesita GPS. El código tiene vencimiento y límite de usos.
- Los votos de ambos modos cuentan igual para la puntuación y el ranking. La visita conserva las mismas reglas de 2 votos por 24 horas y un dispositivo/cuenta por negocio.
- Cada escaneo válido registra una visita con 2 votos disponibles y vence a las 24 horas.
- Solo el primer voto de cada escaneo acredita puntos; el segundo voto cuenta para el ranking pero no vuelve a sumar puntos.
- Al usar los 2 votos o al vencer el plazo, la visita queda como histórica (`used` o `expired`).
- Cada cliente puede puntuar un plato una vez por mes calendario y cambiar esa puntuación una sola vez durante el mes.
- Un nuevo voto mensual sustituye el voto anterior de ese cliente al calcular la puntuación del plato; no se cuenta como otra opinión independiente.
- Escala entera de 1 a 5.
- El Top 3 usa las calificaciones de los últimos 12 meses, con peso por antigüedad y mínimo de cinco calificaciones.
- La publicación mensual guarda una captura de los rankings y no altera las capturas anteriores.
- Si una categoría no tiene calificaciones suficientes, no se genera una captura vacía.
- Los logros se reinician por nivel: los fáciles cada mes, los intermedios cada 2 meses y los épicos/secretos cada 3 meses. El progreso y la recompensa se calculan por ciclo, y un mismo logro solo se otorga una vez dentro de cada ciclo.
- Después de canjear un cupón, el cliente puede adquirir otro igual si queda stock, esperando 12 horas desde el canje.

## Reset de fidelización

Para reiniciar puntos, logros, cupones, votos, visitas, códigos de entrega y rankings:

```powershell
npm run reset:loyalty
npm run reset:loyalty -- --confirm
```

El primer comando simula el reset y muestra cuántos registros se borrarían. El segundo ejecuta el reset. Conserva cuentas, negocios, platos, categorías y favoritos; restaura el stock de los cupones comprados. Si quieres conservar las capturas de rankings y los distintivos, usa `--keep-rankings`.
