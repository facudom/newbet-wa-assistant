-- Referencia del negocio en el CRM (la devuelve crm_registrar_pedido del MCP de Sabre).
ALTER TABLE requests ADD COLUMN crm_ref TEXT;
ALTER TABLE requests ADD COLUMN crm_status TEXT;
