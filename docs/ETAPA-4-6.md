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
- `cotizar NB-0001 solo vuelos directos, sin LATAM` cotiza con una instrucción.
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
