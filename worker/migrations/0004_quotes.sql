-- Etapa 4-6: cotizaciones hechas por el asistente (modo consulta, sin reservas).
CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id INTEGER NOT NULL,
  status TEXT NOT NULL,                -- en_curso | lista | sin_opciones | error
  instruction TEXT,                    -- instrucción tuya desde el grupo, si la hubo
  options TEXT,                        -- JSON: vuelos, precio, equipaje de cada alternativa
  internal_summary TEXT,
  client_draft TEXT,
  steps INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_quotes_request ON quotes(request_id, id);

ALTER TABLE usage_daily ADD COLUMN quotes INTEGER NOT NULL DEFAULT 0;
