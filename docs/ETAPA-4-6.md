# Etapas 4 a 6: cotización automática al grupo

## Qué hace
1. Cuando llega un **pedido nuevo** con destino y fecha, el asistente lo pone en la cola de cotización (una por vez, porque Sabre tiene una sola área de trabajo).
2. Claude (Opus) busca en Sabre **solo en modo consulta**, con el perfil "asistente" del MCP (usuario bot, sin emitir, cancelar ni guardar tarifas): disponibilidad → vender en el área de trabajo → cotizar con equipaje → leer los vuelos (`sabre_itinerario_datos`) → registrar la alternativa → ignorar. Siempre termina con `sabre_ignorar`.
3. Por cada alternativa (máximo 3), el cotizador de vouchers arma el mismo diseño de "Copiar → Como imagen" y el navegador de Cloudflare le saca la foto (792 px, escala 2).
4. Al grupo **Pedidos NB** llegan:
   - el resumen interno (precio neto si hay recargo, notas técnicas, faltantes);
   - una imagen por alternativa, lista para reenviar;
   - el borrador para el cliente, en un mensaje aparte, para reenviarlo tal cual.

## Comandos en el grupo
- `cotizar NB-0001` vuelve a cotizar un pedido.
- `cotizar BUE MIA 20/12 economy con American` (texto libre) crea un pedido nuevo y lo cotiza.
- `cotizar NB-0001 solo vuelos directos, sin LATAM` cotiza con una instrucción.
- `disponibilidad Buenos Aires–Miami 20/12` (o `dispo BUE MIA 20/12 AA`) muestra la pantalla de disponibilidad de Sabre (solo consulta).
- `pausa` también frena la cola de cotizaciones.

## Configuración (wrangler.jsonc)
- `AUTO_QUOTE` "1" cotiza sola los pedidos nuevos; con "0" solo cotiza con el comando.
- `QUOTE_DAILY_LIMIT` es el máximo de cotizaciones por día (20).
- `PRICE_MARKUP_PERCENT` es el recargo sobre el precio de Sabre que se muestra al cliente (0).
- Secreto `VOUCHERS_API_SECRET`: el mismo valor que `ASSISTANT_API_SECRET` en newbet-vouchers.

## Seguridad
- Las herramientas de emisión, cancelación y reserva no se le ofrecen al modelo, y si las pide se rechazan sin llegar a Sabre.
- A Claude solo llega la conversación con teléfonos, mails y documentos ocultos.
- Las imágenes se guardan 7 días en el Durable Object y se bajan con un enlace firmado que vence en 1 hora.
- El gateway solo baja imágenes del host del worker y solo envía al grupo privado.

## Equipaje y reservas (agregado)
- En económica cada alternativa se cotiza **sin valija y con 1 valija despachada**; el resumen y el borrador muestran los dos precios.
- Las imágenes llevan solo los vuelos (sin precio ni equipaje) y se sacan con un solo navegador por cotización (Cloudflare limita cuántos se abren por minuto; si frena, espera y reintenta).
- **Reservas automáticas** (`AUTO_BOOK` "1"): si el cliente escribió nombre y apellido completos de todos los pasajeros, el asistente deja reservada la alternativa (sin emitir), con el teléfono de la agencia (`AGENCY_PHONE`) y la cotización guardada.
  - Una sola reserva por aerolínea (la más cercana al horario pedido): la aerolínea cancela duplicadas.
  - Los apellidos y nombres tienen que aparecer en la conversación; si no, no reserva.
  - Nunca reserva para el cliente de prueba de `simular`.
  - El localizador aparece en el resumen interno (🧾) y el pedido queda en estado "reservado".
  - No emite ni cancela: esas herramientas no existen para el asistente.

## Asistente en el grupo (texto libre)

Todo lo que Facundo escribe en "Pedidos NB" y no es un comando fijo lo atiende un asistente (Sonnet) que
entiende lenguaje natural, consulta Sabre por el MCP (perfil "asistente") y contesta en el grupo:
disponibilidad, tarifas, ver un PNR, cotizar algo puntual, crear una reserva nueva con los nombres que
él escribe, modificar una reserva existente que él indique (cambio de vuelo, nombres, contactos, SSR,
remarks, recotizar; cierra con 6AW + ER vía vista previa), listar/ver pedidos y mandar un pedido a la cotización completa (`cotizar_pedido`, `nuevo_pedido`).

- Responde "👀 Lo veo…" al recibir y después la respuesta. Tiene prioridad sobre la cola de cotizaciones.
- Recuerda las últimas 12 intervenciones de las últimas 6 h (para seguir la charla: "dale", "la segunda").
- Si citás un mensaje, el texto citado va como contexto.
- Cancela una reserva si se lo pedís (sabre_cancelar_reserva, 6AW), solo con un localizador que aparece en
  lo que escribiste o en la charla con él.
- No puede emitir ni usar colas (no tiene las herramientas y el MCP lo bloquea). `sabre_confirmar` solo acepta el código de una vista previa generada en la misma consulta,
  y el MCP solo deja confirmar el cierre ER.
- Límite diario: `ASSISTANT_DAILY_LIMIT` (100 por defecto). En el registro de auditoría no se guarda el texto.
- "sí"/"no" sin citar van a la lista negra solo si la pregunta es más nueva que la última respuesta del asistente.

## Audios (Whisper, sin Claude)

- El gateway baja cada nota de voz en vivo y la manda al Worker (`POST /transcribe`, firmado con BRIDGE_SECRET).
- El Worker transcribe con Whisper (`@cf/openai/whisper-large-v3-turbo`, Workers AI) solo si el chat se va a
  procesar: nunca lista negra, grupos no incluidos ni en pausa. Límite diario: `TRANSCRIBE_DAILY_LIMIT` (300).
- La transcripción entra a la conversación como `[audio, transcripción] …` y la usan el clasificador y la cotización.
- En "Pedidos NB": audio reenviado → responde solo con la transcripción; audio grabado por Facundo → transcripción
  y además lo atiende el asistente como una instrucción.
- El audio no se guarda y el texto no va a los logs (la auditoría guarda solo tamaño y largo).
