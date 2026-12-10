# CRM de New Bet

El asistente carga cada pedido de WhatsApp en el CRM y registra en ese negocio cada alternativa que cotiza.
Se activa con `CRM_ENABLED` = "1" (wrangler.jsonc). Contrato: `docs/CONTRATO-ASISTENTES.md` del CRM.

## Quién habla con el CRM

Nadie en este worker tiene claves del CRM. Todo pasa por el MCP de Sabre (service binding `SABRE`, perfil
"asistente"), que tiene las claves como secretos de Cloudflare:

- `crm_registrar_pedido` → clave del **asistente de WhatsApp** (el CRM muestra «Pedido por WhatsApp · Cargado por asistente de WhatsApp»).
- `crm_registrar_cotizacion` → clave del **asistente de Sabre** («Cotizado por asistente de Sabre»).

Las dos herramientas las llama el código, no el modelo: el cotizador (Claude) no las ve.

## Flujo

1. **Clasificación** (`chat.ts`). Un `pedido_nuevo` abre su negocio con la clave **chat + primer mensaje del pedido**
   (`chat_id` = JID canónico, `primer_mensaje_id` = el primer mensaje de la tanda). Se guarda en `requests`:
   `crm_first_msg`, `crm_ref` (referencia del negocio), `crm_code`, `crm_status`, `crm_error`.
   - Lo que continúa un pedido (misma conversación, `relates_to_open_request` o categoría ≠ pedido_nuevo) reusa la
     misma clave y completa el negocio, sin pisar el resumen.
   - Un pedido nuevo en el mismo chat lleva la clave de su propio primer mensaje: es otro negocio.
   - Grupos y categorías que no son pedidos no se cargan.
   - En D1 no quedan teléfonos: el JID va solo al MCP; la referencia local (si el CRM no contestó) es un hash.
2. **Cotización** (`runner.ts`). La referencia viaja en `QuoteInput.crmRef`. Si el pedido no llegó al CRM al
   clasificarlo (por ejemplo, el MCP no respondió), se reintenta con la misma clave antes de cotizar.
   Nunca se deduce el negocio por el último chat, el nombre o el destino.
3. **Cada alternativa** (`agent.ts`). Después de `registrar_opcion` (vuelos todavía vendidos) el código llama a
   `crm_registrar_cotizacion` con `fuente: ultima_cotizacion`; el MCP lee los importes, tramos y moneda de Sabre.
   Si además se reservó, se vuelve a registrar con `fuente: reserva` y el localizador: es la misma opción (la clave
   de opción sale de los vuelos), ahora con PNR y vencimiento. Nunca se vuelve a reservar por el CRM.
4. **Resumen interno**: cada alternativa muestra «🗂️ CRM: registrada / pendiente / no se registró».

Si el CRM falla de forma transitoria, el MCP guarda el envío y lo reintenta solo (sin tocar Sabre). Un error del
CRM nunca corta la clasificación ni la cotización. Las cotizaciones manuales (`cotizar …` sin pedido, asistente
del grupo) siguen como siempre, sin CRM.
