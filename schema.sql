-- SNAP D1 schema. One statement per line. Idempotent (safe to re-run).
-- Auto-applied at runtime on first request (src/db.js) and by scripts/setup.mjs for remote deploys.

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'openai', label TEXT NOT NULL, base_url TEXT, model TEXT NOT NULL, api_key_enc TEXT, embedding_model TEXT, is_default INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, greeting TEXT NOT NULL, persona TEXT NOT NULL, refuse_topics TEXT NOT NULL DEFAULT '[]', live_intents TEXT NOT NULL DEFAULT '[]', brand TEXT NOT NULL DEFAULT '{}', embedding_provider TEXT NOT NULL DEFAULT 'auto', embedding_model TEXT, llm_provider_id TEXT, cascade TEXT NOT NULL DEFAULT '{"stormThreshold":0.88,"retrievalThreshold":0.75,"llmEnabled":true}', whatsapp_number_id TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL, source_type TEXT NOT NULL, source_ref TEXT, chunk_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, doc_id TEXT NOT NULL, ord INTEGER NOT NULL, title TEXT, url TEXT, text TEXT NOT NULL, vec TEXT NOT NULL, norm REAL NOT NULL, dims INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_chunks_bot ON chunks(bot_id);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE TABLE IF NOT EXISTS storm (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL, qvec TEXT NOT NULL, norm REAL NOT NULL, dims INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, origin TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_storm_bot ON storm(bot_id);
CREATE TABLE IF NOT EXISTS connectors (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', config_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_status TEXT, last_checked TEXT, last_latency_ms INTEGER, last_error TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_connectors_bot ON connectors(bot_id);
CREATE TABLE IF NOT EXISTS conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'web', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_conv_session ON conversations(bot_id, session_id);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, conversation_id INTEGER NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, layer TEXT, sources TEXT, latency_ms INTEGER, promoted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_bot_time ON messages(bot_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
-- E8: the unknown-questions queue filters on bot/layer/role/promoted.
CREATE INDEX IF NOT EXISTS idx_messages_unknown ON messages(bot_id, layer, role, promoted);
CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, conversation_id INTEGER, session_id TEXT, name TEXT, email TEXT, phone TEXT, question TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_leads_bot ON leads(bot_id);
CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, chats INTEGER NOT NULL DEFAULT 0, llm_calls INTEGER NOT NULL DEFAULT 0, embed_calls INTEGER NOT NULL DEFAULT 0, leads INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0);
-- F14: seed the built-in Workers AI provider ONLY while the providers table is
-- empty (first boot). INSERT OR IGNORE would re-create the row after the owner
-- deliberately deletes it.
INSERT INTO providers (id, kind, label, model, is_default, enabled, created_at)
SELECT 'workers-ai', 'workers-ai', 'Cloudflare Workers AI (built-in, no key)', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1, 1, datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM providers);
