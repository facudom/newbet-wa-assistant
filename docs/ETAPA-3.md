# Etapa 3: recepción, agrupación y clasificación

## Cómo funciona

```
WhatsApp → gateway (VPS) → WaBridge (DO) ──┬─ tus instrucciones en el grupo (pausa / reanudar / estado)
                                           └─ ChatSession (un DO por chat, seudónimo HMAC)
                                                 │ espera 90 s sin mensajes nuevos del cliente
                                                 │ filtro previo sin IA (triviales, chats personales recientes)
                                                 ▼
                                           Claude Haiku 5.5 (salida con esquema fijo, sin herramientas)
                                                 │
                          personal / otro ───────┼──────── pedido de la agencia
                          se borra el texto      │         se crea o actualiza NB-0001 en D1
                          y se silencia 12 h     │         y se avisa al grupo "Pedidos NB"
```

| Pieza | Qué hace |
|---|---|
| `src/chat.ts` (`ChatSession`) | Guarda el contexto del chat (máx. 30 mensajes / 72 h), reinicia la ventana con cada mensaje del cliente, clasifica, crea o actualiza el pedido y avisa |
| `src/classifier.ts` | Prompt fijo + esquema (categoría, confianza, resumen, origen, destinos, fechas, pasajeros, clase, presupuesto, preferencias, faltantes). Modelo `claude-haiku-5-5`, esfuerzo bajo |
| `src/redact.ts` | Oculta teléfonos, mails, DNI, pasaportes y tarjetas antes de mandar texto a Claude. Detecta mensajes triviales y palabras de viajes |
| `src/notify.ts` | Formato del aviso al grupo |
| `migrations/0002_requests.sql` | `requests`, `request_notifications`, `classifications`, `usage_daily`, `included_groups` |

Categorías: pedido nuevo, consulta comercial, seguimiento de cotización, modificación de reserva,
confirmación de pasajeros, requiere tu atención, personal, otro.

Si el chat ya tiene un pedido abierto (últimos 14 días), un seguimiento actualiza ese mismo pedido en lugar de crear otro.

## Probar sin otro teléfono

En el grupo: `simular Hola, quiero cotizar Madrid para 2 del 10 al 25 de marzo`.
El texto entra como si lo mandara un "🧪 Cliente de prueba" (siempre el mismo chat ficticio, así se pueden
probar seguimientos con otro `simular ...`) y pasa por la agrupación y la clasificación reales.

## Lista negra

Cuando un chat parece personal, el asistente pregunta **una sola vez** en el grupo:
"🙈 Este chat parece personal: *Nombre · teléfono*. ¿Lo agrego a la lista negra?".
- Respondé citando ese mensaje con **sí** → el chat no se revisa más y se borra lo guardado.
- **no** → se sigue revisando y no vuelve a preguntar.
- Si hay una sola pregunta pendiente (últimas 24 h) podés contestar sin citar.
- **lista negra** en el grupo muestra la lista.

Los grupos de WhatsApp no se revisan nunca, salvo que los incluyas a mano.

## Privacidad, seguridad y costos

- **Grupos de WhatsApp:** se ignoran salvo que los incluyas (`POST /admin/groups`). Exclusiones de contactos: `POST /admin/exclusions`.
- **Texto guardado:** solo el contexto reciente de cada chat dentro de su Durable Object; si Claude lo marca como personal, se borra.
  En D1 quedan los pedidos (resumen y datos del viaje, sin teléfonos) y metadatos de cada clasificación.
- **Prompt injection:** los mensajes de terceros van marcados como datos; el clasificador no tiene herramientas
  y su salida está forzada a un esquema. No puede responder a nadie ni ejecutar nada.
- **Límite diario:** `CLASSIFIER_DAILY_LIMIT` (300). Al alcanzarlo avisa una vez al grupo.
  Costo estimado con Haiku 5.5: menos de USD 0,001 por clasificación.
- **Pausa:** escribí `pausa` en el grupo (o `POST /admin/pause`). `reanudar` para volver. `estado` muestra el resumen.

## Configuración

| Nombre | Dónde | Valor |
|---|---|---|
| `ANTHROPIC_API_KEY` | Secreto del Worker (panel de Cloudflare) | Clave de console.anthropic.com. Sin ella no se clasifica nada |
| `BATCH_WINDOW_SECONDS` | `wrangler.jsonc` | 90 |
| `CLASSIFIER_DAILY_LIMIT` | `wrangler.jsonc` | 300 |

Incluir un grupo de WhatsApp en el análisis:
```bash
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -d '{"jid":"120363...@g.us","label":"Viaje Pérez"}' https://<worker>/admin/groups
```

## Pruebas

`worker`: 22 pruebas (15 nuevas, incluida la lista negra): minimización de datos, filtros previos, agrupación de varios mensajes en una sola
llamada, creación del pedido y aviso, seguimiento sobre el mismo pedido, borrado y silencio de chats personales,
límite diario, grupos excluidos por defecto, reintento si falla Claude, comandos del grupo, formato del aviso y la
llamada exacta a la API (modelo, esquema, esfuerzo, caché, sin herramientas, sin teléfonos).
La prueba con mensajes reales se hace en producción después de cargar `ANTHROPIC_API_KEY`.
