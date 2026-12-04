# New Bet WhatsApp Assistant

Asistente que monitorea WhatsApp (vía WhatsApp Web), detecta pedidos de clientes de la agencia,
consulta Sabre a través del MCP existente (`facudom/sabre-mcp`), genera cotizaciones con el
cotizador de New Bet (`facudom/newbet-vouchers`) y envía resultados y borradores **solo** a un grupo
privado de WhatsApp. Nunca responde a clientes ni emite boletos.

Estado: Etapa 1 cerrada ([análisis](docs/ETAPA-1-ANALISIS.md)); Etapa 2 en curso ([WhatsApp + puente](docs/ETAPA-2.md)).

## Estructura prevista

```
shared/    Protocolo del puente (lo usan los dos lados)
gateway/   Servicio Docker (Node + Baileys) en el VPS: conexión persistente a WhatsApp
worker/    Cloudflare Worker: Durable Objects, D1, Queues, R2, Browser Run, Claude, Sabre MCP
docs/      Análisis, decisiones y guías
```
