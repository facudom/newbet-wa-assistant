-- Etapa 3: pedidos detectados, clasificaciones y grupos incluidos.

-- Pedidos de clientes. El código visible es NB-<id con 4 dígitos>.
-- Guarda el resumen y los datos del viaje (necesarios para cotizar), nunca teléfonos ni documentos.
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_hash TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'nuevo',     -- nuevo | en_curso | cotizado | reservado | descartado | cerrado
  client_name TEXT,
  summary TEXT NOT NULL,
  data TEXT,                                 -- JSON con destinos, fechas, pasajeros, clase, faltantes
  needs_human INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_requests_chat ON requests(chat_hash, updated_at);

-- Qué mensaje del grupo privado corresponde a qué pedido (para responder citando, Etapa 7).
CREATE TABLE IF NOT EXISTS request_notifications (
  cmd_id TEXT PRIMARY KEY,
  request_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_notif_request ON request_notifications(request_id);

-- Resultado de cada clasificación: solo metadatos.
CREATE TABLE IF NOT EXISTS classifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_hash TEXT NOT NULL,
  category TEXT NOT NULL,
  confidence REAL,
  messages INTEGER NOT NULL,
  request_id INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_class_chat ON classifications(chat_hash, at);

-- Consumo diario del clasificador (límite configurable).
CREATE TABLE IF NOT EXISTS usage_daily (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  limit_notified INTEGER NOT NULL DEFAULT 0
);

-- Grupos de WhatsApp que se analizan (por defecto los grupos se ignoran).
CREATE TABLE IF NOT EXISTS included_groups (
  chat_hash TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
