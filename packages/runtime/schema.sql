-- SNAP v2 runtime schema. One statement per line. Idempotent (safe to re-run).
-- Applied at runtime on first request (db.js) and by scripts/provision.mjs for remote deploys.

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, greeting TEXT NOT NULL, persona TEXT NOT NULL, refuse_topics TEXT NOT NULL DEFAULT '[]', live_intents TEXT NOT NULL DEFAULT '[]', brand TEXT NOT NULL DEFAULT '{}', embedding_provider TEXT NOT NULL DEFAULT 'auto', embedding_model TEXT, llm_provider_id TEXT, flow_json TEXT, memory_turns INTEGER NOT NULL DEFAULT 8, crawl_interval_hours INTEGER NOT NULL DEFAULT 0, crawl_root TEXT, cascade TEXT NOT NULL DEFAULT '{"stormThreshold":0.88,"retrievalThreshold":0.75,"llmEnabled":true}', whatsapp_number_id TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL, source_type TEXT NOT NULL, source_ref TEXT, status TEXT NOT NULL DEFAULT 'ready', error TEXT, chunk_count INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0, r2_key TEXT, job_id TEXT, created_at TEXT NOT NULL, updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_docs_bot ON docs(bot_id);
CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, doc_id TEXT, name TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, r2_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'uploaded', error TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_files_bot ON files(bot_id);
CREATE TABLE IF NOT EXISTS crawl_jobs (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, kind TEXT NOT NULL, root TEXT NOT NULL, max_pages INTEGER NOT NULL DEFAULT 200, status TEXT NOT NULL DEFAULT 'queued', pages_done INTEGER NOT NULL DEFAULT 0, pages_ok INTEGER NOT NULL DEFAULT 0, pages_failed INTEGER NOT NULL DEFAULT 0, error TEXT, started_at TEXT, finished_at TEXT, next_run_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_crawl_bot ON crawl_jobs(bot_id);
CREATE TABLE IF NOT EXISTS chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, doc_id TEXT NOT NULL, ord INTEGER NOT NULL, title TEXT, url TEXT, text TEXT NOT NULL, vec TEXT NOT NULL, norm REAL NOT NULL, dims INTEGER NOT NULL, vidx INTEGER NOT NULL DEFAULT 1);
CREATE INDEX IF NOT EXISTS idx_chunks_bot ON chunks(bot_id);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE TABLE IF NOT EXISTS storm (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL, qvec TEXT NOT NULL, norm REAL NOT NULL, dims INTEGER NOT NULL, vidx INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, origin TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_storm_bot ON storm(bot_id);
CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, type TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', config_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_status TEXT, last_checked TEXT, last_error TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_connections_bot ON connections(bot_id);
CREATE TABLE IF NOT EXISTS named_queries (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, connection_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', sql_text TEXT NOT NULL, parameters TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_nq_bot ON named_queries(bot_id);
CREATE TABLE IF NOT EXISTS conversations (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'web', summary TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_conv_session ON conversations(bot_id, session_id);
CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, conversation_id INTEGER NOT NULL, session_id TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'web', role TEXT NOT NULL, content TEXT NOT NULL, layer TEXT, sources TEXT, trace TEXT, latency_ms INTEGER, promoted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_messages_bot_time ON messages(bot_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_messages_unknown ON messages(bot_id, layer, role, promoted);
CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, conversation_id INTEGER, session_id TEXT, name TEXT, email TEXT, phone TEXT, question TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_leads_bot ON leads(bot_id);
CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, chats INTEGER NOT NULL DEFAULT 0, llm_calls INTEGER NOT NULL DEFAULT 0, embed_calls INTEGER NOT NULL DEFAULT 0, leads INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS limits (key TEXT PRIMARY KEY, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'openai', label TEXT NOT NULL, base_url TEXT, model TEXT NOT NULL, api_key_enc TEXT, embedding_model TEXT, is_default INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, content='chunks', content_rowid='id', tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS storm_fts USING fts5(question, content='storm', content_rowid='id', tokenize='unicode61');
-- FTS sync triggers (external-content tables stay in sync automatically)
CREATE TRIGGER IF NOT EXISTS chunks_fts_insert AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_fts_delete AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS storm_fts_insert AFTER INSERT ON storm BEGIN
  INSERT INTO storm_fts(rowid, question) VALUES (new.id, new.question);
END;
CREATE TRIGGER IF NOT EXISTS storm_fts_delete AFTER DELETE ON storm BEGIN
  INSERT INTO storm_fts(storm_fts, rowid, question) VALUES ('delete', old.id, old.question);
END;
-- FTS one-time rebuild happens in db.js (settings flag 'fts_rebuilt') instead
-- of here: a rebuild on every isolate boot would rescan the whole store.
INSERT INTO providers (id, kind, label, model, is_default, enabled, created_at)
SELECT 'workers-ai', 'workers-ai', 'Cloudflare Workers AI (built-in, no key)', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 1, 1, datetime('now')
WHERE NOT EXISTS (SELECT 1 FROM providers);
