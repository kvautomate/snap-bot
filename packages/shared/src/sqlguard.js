// SNAP v2 — guarded natural-language-to-SQL.
//
// Safety model (plan §4.6):
//   - the model may only generate a SINGLE SELECT statement;
//   - only allow-listed tables may appear (connection schema allow-list);
//   - LIMIT is enforced (default 20, hard cap 100);
//   - comments, multiple statements, write/DDL keywords and PRAGMA are rejected;
//   - the executor runs the statement with a timeout and a least-privilege
//     read-only database role (the user must provision that role — the guard
//     is a second layer, not the primary defense).
//
// Pure functions — unit-tested.

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 100;

const FORBIDDEN = /\b(insert|update|delete|drop|alter|create|replace|truncate|attach|detach|grant|revoke|vacuum|pragma|reindex|begin|commit|rollback|savepoint|release|explain|analyze|with)\b/i;

export function stripSqlComments(sql) {
  return String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();
}

function stripStrings(sql) {
  // Replace string literals so keyword scanning cannot hit quoted words.
  return String(sql || '').replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
}

// Parse the LIMIT clause (or absence of one) and normalize it.
// Returns { ok, sql, limit, error }.
export function normalizeLimit(sql, { defaultLimit = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) {
  let s = stripSqlComments(sql);
  const m = s.match(/\blimit\s+(\d+)(\s*,\s*(\d+))?\s*;?\s*$/i);
  if (m) {
    // SQLite "LIMIT n" or MySQL-style "LIMIT off, n" (n is the row count there)
    let limit = m[3] ? parseInt(m[3], 10) : parseInt(m[1], 10);
    if (!Number.isFinite(limit) || limit <= 0) limit = defaultLimit;
    if (limit > maxLimit) limit = maxLimit;
    s = s.replace(/\blimit\s+\d+(\s*,\s*\d+)?\s*;?\s*$/i, ' LIMIT ' + limit);
    return { ok: true, sql: s, limit, error: null };
  }
  s = s.replace(/\s*;\s*$/, '');
  return { ok: true, sql: s + ' LIMIT ' + defaultLimit, limit: defaultLimit, error: null };
}

// Extract table names after FROM / JOIN. Handles quoted identifiers.
export function extractTables(sql) {
  const s = stripStrings(stripSqlComments(sql));
  const tables = new Set();
  const re = /\b(?:from|join)\s+([`"[]?[A-Za-z0-9_$.\-]+[`"\]]?)/gi;
  let m;
  while ((m = re.exec(s))) {
    let t = m[1];
    t = t.replace(/^[`"[]+/, '').replace(/[`"\]]+$/, '');
    // skip subquery aliases and functions like "FROM (SELECT …)" (paren already excluded by regex)
    if (/^[A-Za-z0-9_$\-]+(\.[A-Za-z0-9_$\-]+)?$/.test(t)) tables.add(t.toLowerCase());
  }
  return [...tables];
}

// Full guard. Returns { ok, sql, limit, error }.
// schema: [{ table, columns }] — the allow-list delivered to the model and checked here.
export function guardSql(rawSql, schema, { defaultLimit = DEFAULT_LIMIT, maxLimit = MAX_LIMIT } = {}) {
  const sql = stripSqlComments(rawSql);
  if (!sql) return { ok: false, sql: '', limit: 0, error: 'Empty SQL.' };
  if (/;/i.test(sql.replace(/\s*$/, '').replace(/'[^']*'/g, "''").slice(0, -0))) {
    const noStrings = stripStrings(sql);
    if (/;\s*\S/.test(noStrings)) return { ok: false, sql, limit: 0, error: 'Only a single statement is allowed.' };
  }
  if (FORBIDDEN.test(stripStrings(sql))) {
    return { ok: false, sql, limit: 0, error: 'Only read-only SELECT statements are allowed.' };
  }
  if (!/^\s*select\b/i.test(sql)) {
    return { ok: false, sql, limit: 0, error: 'Only SELECT statements are allowed.' };
  }
  const allowed = new Set((schema || []).map((t) => String(t.table || '').toLowerCase()));
  const used = extractTables(sql);
  if (allowed.size) {
    const bad = used.filter((t) => {
      const bare = t.includes('.') ? t.split('.').pop() : t;
      return !allowed.has(bare) && !allowed.has(t);
    });
    if (bad.length) return { ok: false, sql, limit: 0, error: 'Table not allow-listed: ' + bad.join(', ') };
  }
  return normalizeLimit(sql, { defaultLimit, maxLimit });
}

// Build the schema description block that goes into the LLM prompt.
export function schemaPrompt(schema) {
  return (schema || [])
    .map((t) => `TABLE ${t.table}: ${(t.columns || []).join(', ')}`)
    .join('\n');
}

// Build the NL→SQL system prompt (read-only, single statement, LIMIT hint).
export function sqlSystemPrompt(schema, dialect) {
  return [
    'You convert a business question into ONE read-only SQL SELECT statement (' + (dialect || 'sqlite') + ' dialect).',
    'Rules:',
    '- Output ONLY the SQL statement. No markdown, no comments, no explanation.',
    '- Never use INSERT/UPDATE/DELETE/DDL — SELECT only.',
    '- Only use the tables and columns listed below.',
    '- Always include a LIMIT clause (max ' + MAX_LIMIT + ' rows).',
    '',
    'SCHEMA:',
    schemaPrompt(schema),
  ].join('\n');
}
