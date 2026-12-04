-- Auditoría: quién hizo qué. Nunca guarda texto de mensajes ni datos de pasajeros.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor TEXT NOT NULL,          -- gateway | admin | owner | system
  action TEXT NOT NULL,
  detail TEXT                   -- JSON sin datos sensibles
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);

-- Registro de mensajes entrantes: solo metadatos y el chat seudonimizado (HMAC).
CREATE TABLE IF NOT EXISTS inbound_log (
  message_id TEXT PRIMARY KEY,
  chat_hash TEXT NOT NULL,
  is_group INTEGER NOT NULL,
  from_me INTEGER NOT NULL,
  kind TEXT NOT NULL,
  route TEXT NOT NULL,          -- candidate | owner_command | own_context | excluded | paused | ignored
  source TEXT NOT NULL,         -- notify | append
  sent_at INTEGER NOT NULL,     -- epoch s de WhatsApp
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_inbound_chat ON inbound_log(chat_hash, sent_at);

-- Contactos y grupos excluidos manualmente (por hash; la etiqueta la elige Facundo).
CREATE TABLE IF NOT EXISTS exclusions (
  chat_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
