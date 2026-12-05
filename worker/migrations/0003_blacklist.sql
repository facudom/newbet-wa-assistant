-- Lista negra sugerida: cuando un chat parece personal, el asistente pregunta en el grupo privado
-- si lo agrega a "exclusions". Se pregunta una sola vez por chat.
CREATE TABLE IF NOT EXISTS blacklist_suggestions (
  chat_hash TEXT PRIMARY KEY,
  cmd_id TEXT,                               -- mensaje del grupo con la pregunta (para responder citando)
  label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendiente',  -- pendiente | aceptada | rechazada
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bl_cmd ON blacklist_suggestions(cmd_id);
CREATE INDEX IF NOT EXISTS idx_bl_status ON blacklist_suggestions(status, created_at);
