# New Bet WhatsApp Assistant — Etapa 1: análisis y arquitectura

Fecha: 2026-12-04. Alcance: relevar lo que ya existe (MCP de Sabre, cotizador, CRM),
decidir la arquitectura y dejar definido qué se reutiliza y qué se construye.
No se escribió código de producción en esta etapa.

---

## 1. Qué existe hoy

### 1.1 `facudom/sabre-mcp` — MCP de Sabre (Cloudflare Workers)

| Aspecto | Estado |
|---|---|
| Plataforma | Worker + Durable Object `SabreSession` (uno por email) + KV `OAUTH_KV` |
| Acceso | OAuth 2.1 (`@cloudflare/workers-oauth-provider`) con login de Google limitado a `newbet.com.ar` / `newbetllc.com` |
| Sabre | **Sabre Red Web real** (`SABRE_TRANSPORT=redweb`, PCC `KC0A`). Existe `mock` (pantallas fijas, muy básico). **No hay entorno de certificación.** |
| Usuario bot | `SABRE_BOT_EMAILS` → login automático con EPR + contraseña + TOTP; cada email tiene su propia sesión/área de trabajo |
| Seguridad | Cookie cifrada AES-GCM; comandos serializados por persona; `policy.ts` clasifica lectura / edición / crítico; long sell bloqueado; acciones reales devuelven vista previa + código de un solo uso (10 min) que se ejecuta con `sabre_confirmar` |
| Auditoría | Cada comando se loguea con el email (`"registro":"sabre"`) |

Herramientas (todas en `src/mcp/server.ts`; la lógica de negocio vive dentro de los handlers):

| Herramienta | Uso por el asistente |
|---|---|
| `sabre_estado`, `sabre_disponibilidad`, `sabre_tarifas`, `sabre_ver_pnr`, `sabre_cotizar` (WP / WPNCB / equipaje / WPRQ) | Sí, libre |
| `sabre_vender` (venta desde disponibilidad, ida antes que vuelta, ARNK automático) | Sí (no guarda nada) |
| `sabre_itinerario` (HTML New Bet determinístico, `IT-…`) | Sí; fuente de datos estructurados para el cotizador (ver §4) |
| `sabre_ignorar` | Sí |
| `sabre_crear_reserva` → `sabre_confirmar` | Sí, con compuerta determinística (Etapa 8) |
| `sabre_comando` | Solo comandos de **lectura** (RD reglas, `*P`, `VI*`…) |
| `sabre_cancelar_reserva` | No en v1; luego solo con autorización explícita desde el grupo |
| `sabre_emitir` | **Nunca** — ni expuesta ni ejecutable |
| `gmail_*` | No |

**Reglas operativas ya escritas y probadas** en `docs/TAREA-DIARIA.md` (tarea programada de Gmail):
armado de la "ficha" del pedido, criterios de candidatos (directos primero, conexiones 1 h nac. / 2 h int. / máx. 6 h,
sin escalas nocturnas, descartar 01–05 h si hay alternativa), elección de 2–3 opciones de aerolíneas distintas,
reglas de reserva (nombres completos de todos los pasajeros, teléfono de agencia `1152747500` por defecto,
`guardar_cotizacion`, `sabre_ver_pnr` + `sabre_itinerario` después de reservar), separación nota interna / borrador,
"no incluir precios en la respuesta al cliente". **El asistente de WhatsApp debe reutilizar este reglamento tal cual**
(se extraerá a un archivo compartido para no mantener dos copias divergentes).

### 1.2 Cotizador con exportación de imagen para WhatsApp — `facudom/newbet-vouchers`

- Worker en `vouchers.newbet.com.ar` (login Google o pase HMAC desde el CRM). Sin bindings (D1/R2/KV/Browser).
- `renderAirVoucher(v: AirVoucher, agency, opts)` (`src/voucher/render-air.ts:201`) es **puro y determinístico**
  (template `voucher_aereo.html`, tablas + CSS inline, 760 px). Modo cotización = `issued` sin setear +
  `pricePerPerson` + `comments`. Multilenguaje (`lang`).
- La imagen para WhatsApp ("Copiar → Como imagen") se genera **solo en el navegador** con html2canvas
  (`src/client/export-entry.ts`, 760 px, escala ≤ 2). **No hay API de render ni export server-side.**
- `sabre-mcp/newbet-vouchers/` es una copia vieja y parcial; no se usa. La canónica es `facudom/newbet-vouchers`.

### 1.3 CRM — `New-Bet/newbet-disney-crm` (Next.js + Postgres, VPS Hetzner CAX11)

- Documentos New Bet (`documents/newbet/`): cotización multi-servicio en **PDF** (@react-pdf) y **texto** para
  `wa.me`. No genera imágenes. Atado a Prisma. → **No es el cotizador de este flujo.**
- Módulo **Bot Sabre** (`bot-sabre/`, ADR 0039): chat web de admins → Claude → cliente MCP (Streamable HTTP + OAuth)
  contra sabre-mcp, con confirmaciones, límites de costo, auditoría y simuladores (LLM y Sabre, más completo que el mock
  del MCP). **No tiene WhatsApp ni clasificación de mensajes.** Es un antecedente de patrón (cliente MCP de servidor,
  clasificación READ/WRITE/HIGH de tools, prompt anti-injection), no código reutilizable directo (Next.js / Node).
- No existe ninguna integración real con WhatsApp en ningún repo (solo enlaces `wa.me`).

---

## 2. WhatsApp Web: biblioteca y dónde corre

### Biblioteca: **Baileys** (`@whiskeysockets/baileys` 7.x)

| Criterio | Baileys | whatsapp-web.js |
|---|---|---|
| Mecanismo | WebSocket directo al protocolo de WhatsApp Web (sin navegador) | Chromium + Puppeteer controlando web.whatsapp.com |
| Recursos | ~50–150 MB RAM | 300–600 MB RAM (Chromium) |
| Fragilidad | Cambios de protocolo (se actualiza seguido; v7.0.1 publicada 03-12-2026) | Se rompe con cada cambio de la UI web (casos de "atascado en 99 %" en 2026) |
| Sesión | `AuthenticationState` serializable → se puede cifrar y respaldar | Perfil de Chromium en disco |
| Mensajes pendientes | Recibe los mensajes offline al reconectar + history sync; reconexión manejable por código | Limitado |
| Cloudflare | No corre en Workers/DO (socket saliente permanente, dependencias Node/libsignal) | No corre en Workers; Browser Run tiene sesiones con límite de tiempo |

Riesgo común a ambas: son clientes no oficiales; WhatsApp puede restringir la cuenta. Mitigación: comportamiento
"humano" (solo lectura + envíos únicamente al grupo privado), IP estable, sin envíos masivos.

### Dónde corre la conexión persistente: **Docker en el VPS** (fallback previsto por vos), resto en Cloudflare

Cloudflare Containers fue evaluado y **no conviene hoy** para esta pieza:
- No hay modo "siempre encendido" garantizado; hay reportes de contenedores que se duermen con WebSockets activos
  y de temporizadores de inactividad que se reinician solos.
- Se reinician en cada deploy y con mantenimiento del host, con disco efímero e **IP de salida cambiante**: cada
  reconexión desde otra IP de datacenter aumenta el riesgo de que WhatsApp marque el dispositivo vinculado.

El VPS da IP fija, disco persistente y proceso 24/7. La imagen Docker será la misma, así que si Containers madura se
puede mover sin reescribir. Workers / Durable Objects no pueden mantener esta conexión (no son procesos persistentes).

El **gateway** de WhatsApp es deliberadamente "tonto": no tiene lógica de negocio, ni LLM, ni acceso a Sabre.

---

## 3. Arquitectura propuesta

```
                 VPS (Docker)                                    Cloudflare
┌──────────────────────────────────┐        ┌──────────────────────────────────────────────────────┐
│ wa-gateway (Node + Baileys)      │  WSS   │ Worker "newbet-wa-assistant"                          │
│ · QR / vinculación               │◀──────▶│  ├─ DO WaBridge (singleton): socket del gateway,      │
│ · sesión cifrada (AES-GCM)       │ saliente│  │   pausa general, allowlist de envío, dedupe IDs   │
│ · reconexión + backoff           │ (sin    │  ├─ DO Conversation (1 por chat): ventana de 90 s    │
│ · normaliza eventos              │ puertos │  │   con alarm, contexto acotado                     │
│ · ENVÍA SOLO al grupo privado    │ abiertos)│  ├─ Queue "jobs": clasificación → orquestación      │
│   (segunda validación local)     │        │  │   (consumer con concurrencia 1 para Sabre)         │
└──────────────────────────────────┘        │  ├─ D1: solicitudes, estados, auditoría,             │
                                            │  │   idempotencia, exclusiones, config               │
                                            │  ├─ R2: imágenes de cotización, media (cifrado)       │
                                            │  ├─ Browser Run: HTML del cotizador → PNG              │
                                            │  ├─ Claude API (Haiku 5.5 clasifica, Opus 5.5 orquesta)│
                                            │  └─ Service binding → sabre-mcp (perfil restringido)  │
                                            │                    → newbet-vouchers (render HTML)     │
                                            └──────────────────────────────────────────────────────┘
```

| Componente | ¿Persistente? | Servicio |
|---|---|---|
| Conexión WhatsApp | Sí, 24/7 | Docker en VPS (Baileys) |
| Puente gateway ↔ Cloudflare | Sí (socket entrante al DO, con hibernación) | Durable Object `WaBridge` |
| Ventana de agrupación 90 s por chat | Estado corto | Durable Object `Conversation` + alarms |
| Clasificación / orquestación | No | Worker + Queues (reintentos, backpressure, serialización de Sabre) |
| Datos y auditoría | — | D1 |
| Imágenes / media | — | R2 (con TTL) |
| Render PNG | No | Browser Run (Browser Rendering) |
| Secretos | — | Wrangler secrets (Anthropic, HMAC del gateway, clave de cifrado) |

Por qué el gateway se conecta **hacia** Cloudflare (WebSocket saliente al DO) y no al revés: el VPS no expone puertos,
la autenticación es un secreto compartido + firma HMAC por mensaje, y el DO es el único punto que puede ordenar envíos.

### Envíos: doble validación del destinatario
1. Worker/DO: solo existe una función `sendToPrivateGroup()`; el JID del grupo es configuración del servidor, no viene
   de Claude ni de mensajes.
2. Gateway: rechaza cualquier envío cuyo JID no sea el del grupo configurado en su propio entorno.

No hay ninguna ruta de código que envíe a clientes.

### Bucles y mensajes propios
Tus instrucciones en el grupo privado llegan como `fromMe` (salen de tu misma cuenta). Regla:
- Mensajes `fromMe` **fuera** del grupo privado: se guardan solo como contexto de la conversación (tu respuesta al
  cliente), no disparan procesamiento.
- Mensajes `fromMe` **dentro** del grupo: son instrucciones, salvo que su ID esté en la lista de mensajes enviados por
  el asistente (dedupe en `WaBridge`/D1) → así no se procesa a sí mismo.
- Solo se aceptan instrucciones del JID/LID de tu cuenta.

---

## 4. Integraciones: qué se reutiliza y qué se agrega

### 4.1 Acceso al MCP de Sabre
**Decisión:** el asistente es un **cliente MCP** de sabre-mcp (igual que el Bot Sabre del CRM), por **service binding**
(Worker a Worker, sin salir a internet), con una **identidad propia** (`asistente-whatsapp@newbet.com.ar` en
`SABRE_BOT_EMAILS`) → área de trabajo de Sabre separada de la tuya y de la tarea de Gmail.

Cambio **aditivo** mínimo en sabre-mcp (no toca lo que funciona):
- Un `WorkerEntrypoint` interno (solo accesible por service binding) que arma el mismo `buildServer` con
  `props` fijos y un **perfil de herramientas `asistente`**: no registra `sabre_emitir`, `sabre_cancelar_reserva`
  ni `gmail_*`, y `sabre_comando` rechaza todo lo que no sea "lectura". `sabre_confirmar` en ese perfil solo acepta
  vistas previas de `sabre_crear_reserva`.
- Así la prohibición de emitir se aplica **en el servidor**, no solo en el prompt ni en el cliente.
- Salida estructurada adicional (`structuredContent`) en `sabre_itinerario` y `sabre_cotizar` para no parsear texto
  dos veces.

Alternativa sin tocar sabre-mcp: OAuth como el CRM (login Google una vez, refresh token cifrado). Funciona, pero
la restricción de herramientas quedaría solo del lado cliente. **Recomiendo el service binding.**

### 4.2 Cotizador → imagen
- Reutilizar `renderAirVoucher` de newbet-vouchers **sin cambiar diseño ni template**, en modo cotización, un
  `AirVoucher` por opción → **una imagen por alternativa**.
- Exposición: `WorkerEntrypoint` RPC en newbet-vouchers (`renderAir(voucher) → html`), solo por service binding.
  Cambio aditivo; no se copia código.
- PNG: Browser Run toma screenshot del HTML a 760 px, escala 2 (mismos parámetros que el export actual).
  Diferencia a controlar en Etapa 5: html2canvas usa la fuente Arial del navegador del usuario; en Browser Run se
  inyecta Arimo (métricamente igual a Arial, ya está en `public/fonts/`) para que se vea idéntico. Comparación visual
  lado a lado antes de dar la etapa por cerrada.
- Mapeo Sabre → `AirVoucher`: desde los segmentos estructurados de `sabre_itinerario` (`*I` + `VI*` + decodes),
  precio de venta por persona definido por regla/override desde el grupo ("Cambiá el precio de venta").

### 4.3 Claude
- **Pre-clasificación:** Claude Haiku 5.5 (`claude-haiku-5-5`, USD 0,10 / 0,50 por MTok) con salida estructurada:
  personal / nueva solicitud / consulta / seguimiento / modificación / confirmación de pasajeros / requiere humano.
  Recibe solo el lote agrupado + resumen corto del hilo, con datos personales enmascarados (teléfonos, emails,
  documentos) cuando no son necesarios. Lo personal se descarta sin guardar el texto.
- **Orquestación:** Claude Opus 5.5 (`claude-opus-5-5`, USD 4 / 20) con loop de herramientas propio en el Worker,
  `effort` configurable, prompt caching del system prompt + reglamento + definiciones de tools, y contexto acotado:
  la "ficha" de la solicitud + mensajes relevantes, nunca el chat completo.
- Se evaluó **Managed Agents** (Anthropic hospeda el loop): lo descarto para v1 porque cada llamada a Sabre necesita
  compuertas de código propias (idempotencia, anti-duplicados, allowlist) y el flujo es por eventos; queda como
  opción futura.
- Prompt injection: los mensajes de terceros van como datos delimitados; las herramientas peligrosas no existen en
  el perfil; la confirmación de un PNR la decide **código determinístico** (no el modelo): intención inequívoca
  marcada por el modelo + datos completos validados + clave de idempotencia libre.
- Límites: tope diario de USD y de llamadas por chat/solicitud en D1; pausa general (`/pausa`, `/seguir`).

---

## 5. Seguridad (cómo se cubre cada punto)

| Requisito | Implementación |
|---|---|
| Credenciales de WhatsApp | Estado de Baileys cifrado AES-GCM en el volumen del VPS; clave en env del contenedor; backup cifrado opcional en R2 |
| Secretos | Wrangler secrets; nada en repos |
| Destinatarios autorizados | Doble allowlist (DO + gateway) |
| Auditoría | Tabla `audit_log` en D1 (quién, qué, cuándo, solicitud, tool, resultado) sin contenido sensible |
| Conversaciones personales | No se persisten: solo hash de chat + timestamp para la ventana; TTL corto |
| Logs | Logger con redacción (teléfonos, nombres, documentos, localizadores parciales) |
| Prompt injection | Ver §4.3 |
| Consumo | Topes por día / chat / solicitud; cola con concurrencia controlada |
| Pausa | Flag en `WaBridge` + comando desde el grupo |
| Emisión | Inexistente en el perfil del MCP; cancelaciones/modificaciones solo con tu autorización |
| Pruebas sin reservas reales | Desarrollo contra sabre-mcp con `SABRE_TRANSPORT=mock` (local o un deploy `sabre-mcp-staging`); el mock actual se amplía (aditivo) para cubrir el flujo de reserva |

---

## 6. Riesgos y puntos abiertos

1. **No hay entorno de certificación de Sabre**: solo Red Web real o el mock. Todo el desarrollo y las pruebas de PNR
   van contra el mock; habilitar Sabre real para el asistente es una decisión tuya explícita al final.
2. **Cuenta de WhatsApp**: uso no oficial; riesgo bajo con solo lectura y envíos a un grupo propio, pero no nulo.
3. **Grupo "solo yo"**: WhatsApp exige al menos un participante al crearlo; se crea con alguien y se lo saca.
   Alternativa: el chat "Mensaje a mí mismo".
4. **Fidelidad de la imagen** html2canvas vs Chromium: a validar visualmente en Etapa 5.
5. sabre-mcp recibe cambios aditivos (entrypoint interno, perfil de tools, salida estructurada, mock ampliado):
   van con tests y en PR separado para tu revisión.

---

## 7. Próximo paso: Etapa 2

1. Repo nuevo `newbet-wa-assistant` (monorepo: `gateway/` Docker + `worker/` Cloudflare).
2. Gateway Baileys: QR, sesión cifrada, reconexión con backoff, normalización de eventos, allowlist de envío, healthcheck.
3. Worker + DO `WaBridge`: socket autenticado (HMAC), dedupe de IDs, pausa, envío al grupo privado, D1 con migraciones.
4. Prueba punta a punta: mensaje entrante registrado (sin contenido personal) + "ping" enviado al grupo privado.
5. sabre-mcp (PR aparte): entrypoint interno + perfil `asistente` + tests; el asistente llama a `sabre_estado` contra el mock.

Fuentes externas consultadas: [Baileys](https://github.com/WhiskeySockets/Baileys),
[issue Containers + WebSockets](https://github.com/cloudflare/containers/issues/147),
[Container class docs](https://developers.cloudflare.com/containers/container-class/),
[whatsapp-web.js releases](https://github.com/wwebjs/whatsapp-web.js/releases),
[whatsapp-web.js issue 99 %](https://github.com/wwebjs/whatsapp-web.js/issues/5758).

---

## 8. Decisiones confirmadas (2026-12-04)

- **Cotizador:** confirmado: la función "Copiar → Como imagen" de `vouchers.newbet.com.ar` (`facudom/newbet-vouchers`).
- **Repo:** `facudom/newbet-wa-assistant` (este).
- **VPS:** el Hetzner CAX11 del CRM (2 vCPU / 4 GB + 2 GB swap). Los límites de los contenedores del CRM suman
  ~2,8 GB / 3,25 CPU. El gateway corre con `mem_limit: 256m` y `cpus: 0.25` para que no afecte al CRM; todo lo
  pesado (Claude, Sabre, Browser Run, D1) queda en Cloudflare.
- **Sabre:** se usa el **usuario bot que ya tiene el MCP** (mismo PCC/EPR, contraseña y TOTP). No se crea ninguna cuenta
  nueva. `asistente-whatsapp@newbet.com.ar` es solo la clave interna de sesión del MCP para que el asistente tenga su propia
  área de trabajo y no se cruce con la sesión de Facundo ni con la tarea de Gmail.
