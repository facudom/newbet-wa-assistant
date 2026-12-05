# Etapa 2: conexión persistente de WhatsApp y puente con Cloudflare

## Qué se construyó

| Pieza | Dónde | Qué hace |
|---|---|---|
| `shared/protocol.ts` | gateway + Worker | Tramas del puente, validación estricta, handshake HMAC (ventana 60 s), latido |
| `gateway/` | VPS (Docker) | Baileys 7: QR, sesión **cifrada AES-256-GCM** en disco, reconexión con backoff, normalización de mensajes, bandeja de salida cifrada con confirmación (nada se pierde si se corta), **envío solo al grupo privado** (segunda barrera), healthcheck, logs sin texto ni teléfonos |
| `worker/` | Cloudflare | Durable Object `WaBridge` (WebSocket con hibernación; un solo gateway), deduplicación por ID, ignora sus propios envíos, envíos pendientes con reintento, pausa general, exclusiones, auditoría en D1, rutas `/admin/*` |

Decisiones de comportamiento:
- El dispositivo vinculado **no se marca "en línea"**: el teléfono sigue mostrando notificaciones.
- No se descarga el historial al vincular; al reconectar se recuperan los mensajes pendientes de las últimas
  `RECOVERY_WINDOW_HOURS` (24 h por defecto).
- No se envían confirmaciones de lectura: los clientes no ven el doble tilde azul por el asistente.
- Con la pausa activa no se procesa ni se envía nada, salvo tus instrucciones en el grupo (para poder reanudar).
- En D1 solo quedan metadatos de cada mensaje (tipo, ruta, hora) y el chat **seudonimizado** (HMAC). Ni texto ni teléfonos.

## Pruebas

- `gateway`: 14 pruebas (cifrado, sesión cifrada, bandeja, normalización, política de envío, protocolo, configuración).
- `worker`: 7 pruebas en el runtime de Workers (rutas protegidas, handshake, ack + deduplicación, envío solo al grupo,
  eco propio ignorado, instrucciones del dueño, envíos guardados sin conexión, pausa, exclusiones, tramas inválidas).
- Punta a punta local: imagen Docker real del gateway ↔ `wrangler dev`: conexión autenticada, latido > 60 s,
  reconexión automática tras reiniciar el Worker, envío pendiente conservado y sin salir mientras WhatsApp no está conectado.
- **Pendiente:** prueba con WhatsApp real (vincular por QR). Este entorno de desarrollo no puede abrir el WebSocket
  hacia WhatsApp; se hace en el VPS con los pasos de abajo.

## Puesta en marcha

### 1. Worker (Cloudflare)

Igual que sabre-mcp: conectar el repo en **Cloudflare → Workers & Pages → Create → Import a repository**,
directorio raíz `worker`. Después, en **Settings → Variables and Secrets** del Worker:

| Nombre | Tipo | Valor |
|---|---|---|
| `BRIDGE_SECRET` | Secreto | `openssl rand -hex 32` (el mismo va en el gateway) |
| `ADMIN_TOKEN` | Secreto | `openssl rand -hex 32` |
| `HASH_KEY` | Secreto | `openssl rand -hex 32` |

Migraciones de D1 (una vez, y cada vez que haya una nueva):
`npx wrangler d1 migrations apply DB --remote` (desde `worker/`).

`PRIVATE_GROUP_JID` se carga como variable en el panel del Worker después del paso 3 (`keep_vars` evita que el deploy la borre). El comando de deploy `npm run deploy` aplica también las migraciones de D1.

### 2. Gateway (VPS)

La imagen se publica sola en `ghcr.io/facudom/newbet-wa-gateway` (amd64 + arm64) con cada cambio en `main`.
Como el paquete es privado, el VPS necesita `docker login ghcr.io` con un token de GitHub con permiso `read:packages`.

```bash
sudo mkdir -p /opt/newbet-wa && cd /opt/newbet-wa
# copiar gateway/compose.yaml y gateway/.env.example (como .env) y completar .env
docker compose up -d
docker compose logs -f wa-gateway      # aparece el QR
```

En el teléfono: **WhatsApp → Dispositivos vinculados → Vincular un dispositivo** y escanear el QR.

Si el QR no funciona: poner `PAIRING_PHONE=549...` (tu número, solo dígitos) en `.env`, `docker compose up -d` y en los logs aparece un **código de 8 caracteres**; en el teléfono elegir **Vincular con número de teléfono** e ingresarlo.

Guardá `SESSION_KEY` en un lugar seguro: sin ella, la sesión guardada no se puede leer y hay que volver a vincular.

### 3. Grupo privado

1. Crear el grupo en WhatsApp (por ejemplo "🤖 Asistente New Bet"), agregando a alguien y sacándolo después.
2. Poner `LIST_GROUPS=1` en `.env`, `docker compose up -d`, y buscar el grupo en los logs: muestra nombre y JID.
3. Poner ese JID en `PRIVATE_GROUP_JID` del `.env` (y `LIST_GROUPS=0`) y como variable `PRIVATE_GROUP_JID` en el panel del Worker.
4. Probar: `curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/ping` → llega un mensaje al grupo.

### Administración

```bash
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/status
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/pause     # pausa general
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/resume
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"jid":"5491100000000@s.whatsapp.net","label":"Familia"}' https://<worker>/admin/exclusions
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://<worker>/admin/audit
```
