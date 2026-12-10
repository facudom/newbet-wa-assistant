-- CRM de New Bet: referencia del negocio de cada pedido y clave del pedido (primer mensaje).
-- crm_first_msg: id del primer mensaje de WhatsApp del pedido (la clave en el CRM es chat + este id).
-- crm_ref: referencia que devolvió el CRM (o la local del MCP mientras el CRM no contesta).
ALTER TABLE requests ADD COLUMN crm_first_msg TEXT;
ALTER TABLE requests ADD COLUMN crm_ref TEXT;
ALTER TABLE requests ADD COLUMN crm_code TEXT;
ALTER TABLE requests ADD COLUMN crm_status TEXT;
ALTER TABLE requests ADD COLUMN crm_error TEXT;
