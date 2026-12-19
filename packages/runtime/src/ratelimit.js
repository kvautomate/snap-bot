// SNAP — lightweight abuse protection on the free tier.
// Daily counters live in D1 (table `limits`); check-then-increment is fine at
// this scale (a rare race only means one extra message).

import { nowIso } from '../../shared/src/util.js';
import { getSettings } from './db.js';

export const LIMITS = {
  chatsPerSession: 30,
  chatsPerIp: 120,
  leadsPerSession: 5,
  leadsPerIp: 10, // session IDs are client-controlled, so leads need an IP cap too
  waPerSender: 30, // WhatsApp messages per sender number per day (D7)
};

export async function limitRemaining(env, key, max) {
  const day = nowIso().slice(0, 10);
  const row = await env.DB.prepare('SELECT day, count FROM limits WHERE key = ?').bind(key).first();
  if (!row || row.day !== day) return max;
  return Math.max(0, max - (row.count || 0));
}

export async function incrLimit(env, key, n = 1) {
  const day = nowIso().slice(0, 10);
  await env.DB.prepare(
    `INSERT INTO limits (key, day, count) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = (CASE WHEN limits.day = excluded.day THEN limits.count + excluded.count ELSE excluded.count END),
       day = excluded.day`
  ).bind(key, day, n).run();
}

// Cheap housekeeping, run on ~2% of public requests: stale daily counters
// (one row per unique IP/session per day), expired sessions and messages older
// than the retention setting (E9, default 180 days) would otherwise accumulate
// forever on the free tier's 5 GB D1.
export async function pruneStale(env) {
  if (Math.random() >= 0.02) return;
  const day = nowIso().slice(0, 10);
  try {
    // E9: retention cutoff from the admin setting (7-3650 days, default 180).
    let cutoff = null;
    try {
      const s = await getSettings(env);
      const days = Math.max(7, Number(s.retention_days) || 180);
      cutoff = new Date(Date.now() - days * 86400000).toISOString();
    } catch { /* keep the rest of the housekeeping running if settings fail */ }
    const stmts = [
      env.DB.prepare('DELETE FROM limits WHERE day < ?').bind(day),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(nowIso()),
      env.DB.prepare("DELETE FROM usage WHERE day < date('now', '-90 days')"),
    ];
    if (cutoff) {
      stmts.push(env.DB.prepare('DELETE FROM messages WHERE created_at < ?').bind(cutoff));
      stmts.push(env.DB.prepare('DELETE FROM conversations WHERE created_at < ?').bind(cutoff));
    }
    await env.DB.batch(stmts);
  } catch { /* housekeeping must never break a user-facing request */ }
}
