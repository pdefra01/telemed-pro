# Guía de Despliegue en Coolify — MEDINEX v2.0

Esta guía detalla los pasos exactos para desplegar la plataforma **MEDINEX** en una instancia propia de **Coolify** utilizando el `Dockerfile` multietapa optimizado del proyecto.

---

## 📋 Resumen de Configuración en Coolify

| Parámetro | Valor Recomendado |
|-----------|-------------------|
| **Build Pack / Deployment Type** | `Dockerfile` |
| **Dockerfile Location** | `/Dockerfile` |
| **Port / Destination Port** | `3000` (o `3005` según tu variable `PORT`) |
| **Health Check Path** | `/health` |

---

## 🔑 1. Configuración de Variables en Coolify

> [!IMPORTANT]
> Vite compila las variables que empiezan con `VITE_` dentro del código JavaScript del navegador **durante el tiempo de compilación (Build Time)**. Por lo tanto, deben declararse como **Build Arguments** en Coolify.

### A) Build Arguments / Build Secrets (Variables de Compilación)
Configurar estas variables en la sección **Build Variables / Arguments** de la aplicación en Coolify:

| Variable | Descripción | Ejemplo / Valor |
|----------|-------------|-----------------|
| `VITE_SUPABASE_URL` | URL pública de tu proyecto Supabase | `https://fevdxgmtrhvwiuulopcf.supabase.co` |
| `VITE_SUPABASE_ANON_KEY` | Clave anónima pública de Supabase | `eyJhbGciOi...` |
| `VITE_LIVEKIT_URL` | URL de tu servidor LiveKit (WSS/HTTPS) | `wss://medinex-livekit.com` |

---

### B) Environment Variables (Variables de Tiempo de Ejecución)
Configurar estas variables en la sección **Environment Variables** de Coolify para que `server.js` pueda ejecutar el backend administrativo y generar tokens de videollamada:

| Variable | Descripción | Ejemplo / Valor |
|----------|-------------|-----------------|
| `NODE_ENV` | Entorno de ejecución | `production` |
| `PORT` | Puerto donde escuchará Express | `3000` |
| `SUPABASE_URL` | URL de Supabase para el cliente de administración | `https://fevdxgmtrhvwiuulopcf.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | Clave secreta administrativa (Service Role) | `eyJhbGciOi...` |
| `LIVEKIT_API_KEY` | Clave API de LiveKit para firmar tokens | `APIxxxxxx` |
| `LIVEKIT_API_SECRET` | Clave secreta API de LiveKit | `secretxxxxxx` |
| `MERCADOPAGO_ACCESS_TOKEN` | Token de acceso de producción para Mercado Pago | `APP_USR-...` |
| `MERCADOPAGO_WEBHOOK_SECRET` | Secreto para verificar firmas de webhooks | `...` |
| `MP_DEBIT_SYNC_INTERVAL_HOURS` | Cada cuántas horas el servidor consulta a Mercado Pago los débitos de cada suscripción para registrar rechazos (y cobros) cuyo webhook no llegó (opcional; por defecto `6`). Corre solo si Mercado Pago está configurado | `6` |
| `WHATSAPP_GATEWAY_URL` | URL **interna** del gateway de WhatsApp (ver sección 4) | `http://waha:3000` |
| `WHATSAPP_GATEWAY_API_KEY` | Clave con la que `server.js` llama al gateway | `(cadena larga aleatoria)` |
| `WHATSAPP_GATEWAY_SESSION` | Nombre de la sesión del gateway (opcional) | `default` |
| `DEBIT_PAYMENT_ALERT_PHONES` | Teléfonos (separados por coma, ej. `3870000000,3871111111`) que reciben un WhatsApp cuando se acredita un pago por débito automático y también cuando un cobro por débito automático es rechazado o falla. Requiere el gateway de WhatsApp. Vacío o sin definir = sin avisos (opcional). Los números inválidos se ignoran. Para verificar la configuración sin esperar un cobro real, usá el botón **Probar aviso de cobros** en OCC Billing Center | `3870000000` |
| `WHATSAPP_BOT_ENABLED` | Activa el bot de WhatsApp (sección 5). Solo `true` lo activa | `true` |
| `WHATSAPP_WEBHOOK_HMAC_KEY` | Clave con la que WAHA firma los webhooks del bot; debe ser igual a `WHATSAPP_HOOK_HMAC_KEY` del servicio WAHA | `(cadena larga aleatoria)` |
| `GEMINI_API_KEY` | Clave de la API de Gemini para el bot (Google AI Studio, proyecto con facturación activa) | `AIza...` |
| `BOT_LLM_PROVIDER` | Proveedor del modelo del bot (opcional; hoy solo `gemini`) | `gemini` |
| `BOT_LLM_MODEL` | Modelo del bot (opcional; por defecto `gemini-2.5-flash`) | `gemini-2.5-flash` |
| `BOT_ADHESION_URL` | Link al formulario de adhesión que comparte el bot (opcional) | `https://medinex.duckdns.org/#/adhesion?promoter=LANDING` |
| `EMAIL_VERIFICATION_REQUIRED` | Exige verificar el correo (código OTP) en la adhesión pública. Activado por defecto; solo `false` lo desactiva. Debe coincidir con `VITE_EMAIL_VERIFICATION_REQUIRED` del formulario | `true` |

> **Proxy y límite de intentos (sin variables nuevas).** `server.js` confía en **un** salto de proxy (`app.set('trust proxy', 1)`, el Traefik de Coolify) para conocer la IP real del cliente. El endpoint público `POST /api/adhesion/:id/activate` admite 10 intentos cada 15 minutos por IP (`server/rateLimits.js`) y responde `429` al superarlo. El contador vive en memoria: vale para una sola instancia. Si se agrega otro proxy delante (p. ej. Cloudflare) hay que subir el número de saltos, y si se escala a varias réplicas hace falta un almacenamiento compartido.

---

## 🚀 2. Pasos Paso a Paso en el Panel de Coolify

1. **Crear Nueva Aplicación**:
   - Ir a tu proyecto en Coolify → **+ Add Resource** → **Private Repository** (o Public Repository).
   - Conectar tu repositorio Git donde se encuentra el código de MEDINEX.

2. **Seleccionar Build Pack**:
   - En la configuración general de la aplicación, seleccionar **Dockerfile** como el tipo de construcción.

3. **Ingresar Variables de Entorno y Build**:
   - Copiar y pegar las variables de compilación (Sección 1.A) y de entorno (Sección 1.B).

4. **Configurar Dominio y Health Check**:
   - En **Domains**, agregar tu dominio de producción (ej: `https://app.medinex.com`). Coolify generará automáticamente el certificado SSL mediante Let's Encrypt.
   - En **Health Check**, establecer el path en `/health` y el puerto en `3000`.

5. **Desplegar**:
   - Hacer clic en **Deploy**. Coolify construirá el frontend con Vite, empaquetará el servidor de producción Express y activará la aplicación.

---

## 🔍 3. Verificación del Despliegue

Una vez completado el despliegue en Coolify:
- **Verificar Health Check**: Acceder a `https://tu-dominio.com/health` (debe retornar `{"status":"ok","uptime":...}`).
- **Verificar Aplicación**: Acceder a la URL principal e iniciar sesión con las credenciales de prueba.
- **Verificar Videollamadas**: Entrar a una sala de consulta para confirmar que `server.js` genere correctamente los tokens JWT de LiveKit.

---

## 💬 4. WhatsApp para recetas (celular de la empresa)

Las recetas se envían al paciente **desde el número de la empresa**, nunca desde el celular del médico. Un contenedor **WAHA** queda vinculado al celular de la empresa (como un "dispositivo vinculado", igual que WhatsApp Web) y `server.js` le pide cada envío.

> [!WARNING]
> Es un canal **no oficial**: WhatsApp puede bloquear el número. Usarlo solo para las recetas de pacientes que acaban de tener una consulta, sin envíos masivos ni mensajes repetidos.

### A) Crear el servicio del gateway en Coolify

1. En el mismo proyecto/entorno que la app: **+ Add Resource → Docker Image** con `devlikeapro/waha`.
2. Variables de entorno del servicio:
   - `WAHA_API_KEY` = la misma cadena que pondrás en `WHATSAPP_GATEWAY_API_KEY` de la app. Es la variable que lee esta versión de WAHA: con otro nombre WAHA genera una clave aleatoria en cada reinicio y todo responde 401.
   - `WHATSAPP_DEFAULT_ENGINE` = `GOWS`. Es el motor que logró vincular el número; `WEBJS` falló al escanear y `NOWEB` fue inestable.
   - `WAHA_DASHBOARD_USERNAME` y `WAHA_DASHBOARD_PASSWORD` = usuario y clave del panel. Si no se definen, WAHA genera una clave aleatoria que imprime **una sola vez** en los logs del primer arranque.
   - `WHATSAPP_START_SESSION` = `default` (inicia la sesión al arrancar). El nombre debe ser exactamente `default` (o el valor de `WHATSAPP_GATEWAY_SESSION`).
3. **Persistencia**: montar un volumen en `/app/.sessions`. Sin él, la vinculación se pierde en cada redeploy y hay que volver a escanear el QR.
4. **No publicar el puerto ni asignarle dominio público.** El gateway debe ser alcanzable solo por la red interna de Coolify.
5. En la app, cargar `WHATSAPP_GATEWAY_URL` con la URL interna que Coolify muestra para ese servicio (ej. `http://waha:3000`) y las otras dos variables de la sección 1.B. Redeploy de la app.

6. **Aviso si cae la sesión (opcional pero recomendado):** en la app, cargar `WHATSAPP_ALERT_EMAIL` con el mail del admin. El servidor consulta la sesión cada 2 minutos y manda un mail cuando lleva más de 10 minutos sin estar en `WORKING` (margen para el arranque nocturno), y otro cuando se recupera. Requiere SMTP configurado.

> [!NOTE]
> Los nombres de variables y rutas de WAHA pueden cambiar entre versiones. Confirmalos en la documentación de la versión que instales antes de desplegar.

> [!IMPORTANT]
> En Coolify, un cambio de variables de entorno solo se aplica con **Redeploy**; **Restart** reinicia el contenedor con la configuración vieja. Para confirmar qué valor tiene realmente el contenedor, abrí su pestaña **Terminal** y corré `env | grep -i key`.

### B) Vincular el celular de la empresa (una sola vez)

Antes de empezar: el celular de la empresa debe tener **internet (datos o wifi) y WhatsApp/WhatsApp Business actualizado**. Sin conexión en el celular, WhatsApp muestra "No se pudo vincular el dispositivo" al instante, aunque todo lo demás esté bien.

1. Asignar un **dominio temporal** al servicio del gateway (Coolify → servicio → **Domains** → *Generate Domain*, guardar y **Redeploy**). Es el único momento en que el gateway queda público.
2. Entrar a `<dominio>/dashboard` con `WAHA_DASHBOARD_USERNAME` / `WAHA_DASHBOARD_PASSWORD`.
3. En **Workers** → editar el worker y cargar la API key completa (`WAHA_API_KEY`). El campo recorta visualmente los valores largos: verificá el valor real con `env | grep -i key` en la Terminal del contenedor.
4. En **Sessions**, iniciar la sesión `default` (debe pasar a `SCAN_QR_CODE`).
5. Vincular con **código** (más confiable que el QR, que rota cada ~20 segundos). Dejá el celular en WhatsApp → **Dispositivos vinculados → Vincular un dispositivo → Vincular con número de teléfono** con el teclado listo, y pedí el código:
   ```
   POST <dominio>/api/default/auth/request-code
   X-Api-Key: <WAHA_API_KEY>
   {"phoneNumber": "549XXXXXXXXXX"}
   ```
   (número en formato internacional, sin `+` ni espacios). Ingresá el código de inmediato: vence en pocos segundos.
6. Verificar que la sesión figure en estado **WORKING**.
7. **Quitar el dominio temporal** (dejar el campo *Domains* vacío, guardar) y hacer **Redeploy**: el gateway debe volver a ser solo interno.

Si falla: evitá reintentar en ráfaga (WhatsApp puede bloquear el número); revisá primero la conexión del celular. Si la sesión pasó a `FAILED`, reiniciala (`POST /api/sessions/default/restart`) antes de pedir otro código.

### C) Migración de base de datos

Aplicar con `supabase db push` las migraciones de los registros de envío y de la receta de obra social:
- `20260920010000_prescription_deliveries.sql` (recetas)
- `20260922000000_adhesion_payment_link_deliveries.sql` (link de pago de la adhesión)
- `20260923000000_prescriptions_external_url.sql` (link de receta de obra social)

### D) Mantenimiento y cuidados

- **Conectar el celular al menos una vez cada ~14 días** (abrir WhatsApp con internet); si no, WhatsApp desvincula el dispositivo.
- Si la sesión se cae, el médico verá el aviso *"El WhatsApp de la empresa no está conectado"* y un botón **Reenviar**. Volver a escanear el QR (paso B) y reenviar.
- Cada intento (enviado o fallido) queda en la tabla `prescription_deliveries`.
- El sistema bloquea reenvíos de la misma receta dentro del minuto para proteger el número.

### E) Verificación

1. Hacer una consulta de prueba con receta a un paciente con teléfono válido (formato argentino: con o sin +54 / 9 / 15).
2. Al finalizar, el paciente debe recibir el PDF desde el número de la empresa y el médico ver *"Enviado por WhatsApp"*.
3. Confirmar que en el mensaje **no** aparece el número del médico.

## Edge functions de Supabase (receta sin videoconsulta)

Las edge functions no se publican con Coolify: se despliegan aparte con la CLI de Supabase.

- `issue-prescription` (nueva): el médico emite una receta sin consulta. Verifica que quien llama sea médico y que el destinatario sea afiliado.
- `finalize-consultation` (redeploy): ahora usa el PDF compartido de `supabase/functions/_shared/prescriptionPdf.ts`, sin cambios de comportamiento.

```bash
npx supabase functions deploy issue-prescription
npx supabase functions deploy finalize-consultation
```

No requiere migraciones. Orden sugerido: desplegar las dos funciones y después la app en Coolify (el botón **Nueva receta** llama a `issue-prescription`).

### Tickets de pago en efectivo (Rapipago / Pago Fácil)

Los tickets se generan desde el servidor con la API de Pagos de Mercado Pago (mismo `MERCADOPAGO_ACCESS_TOKEN` y webhook `/api/webhooks/mercadopago` de siempre; no hay variables nuevas). El envío por correo y WhatsApp reutiliza el SMTP y el gateway WAHA ya configurados.

1. **Migración**: aplicar `supabase/migrations/20261125010000_cash_payment_attempts.sql` a producción (`npx supabase db push --linked --dry-run` y después `--yes`).
2. **App**: Redeploy en Coolify. No hay cambios en edge functions.

Orden: primero la migración y después la app (los endpoints `/api/payments/cash-ticket` y `/api/adhesion/cash-ticket` usan la tabla nueva).

**Pago en efectivo sin factura emitida** (el ticket y el link de efectivo ya no exigen una factura emitida; la factura se emite cuando se acredita el pago): hay **tres migraciones nuevas** que **deben aplicarse a producción, en este orden, antes de redeployar la app**:

1. `supabase/migrations/20261127010000_cash_owed_cuota.sql` (función `cash_owed_cuota`: qué cuota debe el afiliado).
2. `supabase/migrations/20261127020000_cash_period_payment.sql` (`post_cash_period_payment` y `claim_cash_payment_period_attempt`; `cash_payment_attempts` pasa a admitir un destino por afiliado y período).
3. `supabase/migrations/20261127030000_cash_link_period_notifications.sql` (**modifica `cash_link_notifications`, tabla que ya está en producción**: `invoice_id` pasa a admitir nulos y se agrega la columna `period`; además `list_cash_link_candidates` y las funciones de envío por período).

Usar `npx supabase db push --linked --dry-run`, confirmar que solo esas tres migraciones están pendientes y después `--yes`. Luego redeployar la app en Coolify. Sin variables nuevas y sin cambios en edge functions.

**Envío del link de efectivo** (botón de asesores/administradores y envío automático del ciclo mensual): hay una **migración nueva**, `supabase/migrations/20261126010000_cash_link_notifications.sql` (tabla `cash_link_notifications` y funciones `claim_cash_link_notification` / `finish_cash_link_notification`), que **debe aplicarse a producción antes de redeployar la app** (`npx supabase db push --linked --dry-run`, confirmar que solo esa migración está pendiente y después `--yes`). Los endpoints `/api/advisor/affiliates/:id/send-cash-link`, `/api/affiliates/:id/send-cash-link` y `/api/admin/billing/send-cash-links` usan esa tabla. No hay variables nuevas (se reutilizan el SMTP y WAHA) ni cambios en edge functions.

---

## 🤖 5. Bot de WhatsApp (número de Medinex)

El mismo número que manda las recetas atiende los mensajes entrantes (por ejemplo, el botón de WhatsApp de medinexsalud.com). WAHA reenvía cada mensaje a `POST /api/whatsapp/webhook` y el bot responde según quién escribe:

- **Persona nueva**: el bot (Gemini) responde dudas solo con la información de medinexsalud.com, comparte el link de adhesión o deriva a un asesor. Al derivar crea un prospecto en el CRM (origen `whatsapp_bot`), lo asigna por turno entre los asesores activos con **"Recibe leads del bot"** prendido (Admin → Asesores) y le avisa al asesor por WhatsApp. Después el bot no responde en ese chat por 7 días.
- **Afiliado** (su teléfono está en un perfil): un mensaje fijo que lo manda a la app y a info@medinex.com.ar, como mucho una vez cada 12 horas.
- **Asesores, médicos y admins**: el bot no responde.
- **Retención**: las conversaciones sin actividad hace 15 días se borran solas (un job diario), porque pueden traer datos de salud. El prospecto del CRM guarda solo el resumen que arma el bot, nunca los mensajes. Si Gemini no responde en 20 segundos, el bot contesta con el mail de contacto.

> [!WARNING]
> El canal no es oficial y es el mismo número de las recetas. El bot espera unos segundos antes de cada respuesta y contesta como mucho 10 mensajes por hora en cada chat. Activalo y mirá el comportamiento los primeros días.

### Pasos

1. **Clave de Gemini**: en Google AI Studio crear una API key en un proyecto con facturación activa (el plan gratuito puede usar los mensajes para entrenar modelos). Una suscripción de Google AI (Plus/Pro) no cubre el uso de la API.
2. **Migración**: aplicar `supabase/migrations/20261116010000_whatsapp_bot.sql` a producción.
3. **App** (variables de la sección 1.B): `WHATSAPP_BOT_ENABLED=true`, `WHATSAPP_WEBHOOK_HMAC_KEY`, `GEMINI_API_KEY`. Redeploy.
4. **Servicio WAHA** (variables de entorno, después Redeploy del servicio):
   - `WHATSAPP_HOOK_URL` = `https://medinex.duckdns.org/api/whatsapp/webhook` (o la URL interna de la app en la red de Coolify + `/api/whatsapp/webhook`).
   - `WHATSAPP_HOOK_EVENTS` = `message`
   - `WHATSAPP_HOOK_HMAC_KEY` = el mismo valor que `WHATSAPP_WEBHOOK_HMAC_KEY` de la app.
5. **Asesores**: en Admin → Asesores prender **"Recibe leads del bot"** en quienes atienden. Sin ninguno prendido, el bot responde con el mail de contacto en lugar de derivar.
6. **Prueba**: escribir al número desde un teléfono que no esté en ningún perfil.

Para apagar el bot sin tocar WAHA: `WHATSAPP_BOT_ENABLED=false` y Redeploy (el webhook responde `404`). Con la app en modo mantenimiento de Coolify, los mensajes no llegan al bot.
