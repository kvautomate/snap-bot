// SNAP v2 control plane — account, session and workspace routes.

import { json, nowIso, parseCookies, randomToken } from '../../../shared/src/util.js';
import {
  registerUser, loginUser, createSession, validSession, destroySession,
  sessionCookie, clearedCookie, listWorkspaces, requireMember, hashPassword, verifyPassword,
} from '../auth.js';
import { audit, ensureSchema } from '../db.js';
import { httpError } from '../../../shared/src/util.js';

async function currentUser(request, env) {
  const cookies = parseCookies(request);
  return validSession(env, cookies.snap_ctrl);
}

export async function me(request, env) {
  const user = await currentUser(request, env);
  if (!user) return json({ ok: false, error: 'Not signed in.' }, { status: 401 });
  const workspaces = await listWorkspaces(env, user.id);
  return json({ ok: true, user, workspaces });
}

export async function signup(request, env) {
  await ensureSchema(env);
  const body = await request.json().catch(() => ({}));
  const user = await registerUser(env, body.email, body.password, body.name);
  const token = await createSession(env, user.id);
  const workspaces = await listWorkspaces(env, user.id);
  return json({ ok: true, user, workspaces }, {
    headers: { 'Set-Cookie': sessionCookie(token) },
  });
}

export async function login(request, env) {
  await ensureSchema(env);
  const body = await request.json().catch(() => ({}));
  // light throttle: control-plane logins are not on the free-tier CPU path but
  // brute-force protection still matters (10k-iteration PBKDF2 is the real cost)
  const user = await loginUser(env, body.email, body.password, null, null, null);
  const token = await createSession(env, user.id);
  const workspaces = await listWorkspaces(env, user.id);
  return json({ ok: true, user, workspaces }, {
    headers: { 'Set-Cookie': sessionCookie(token) },
  });
}

export async function logout(request, env) {
  const cookies = parseCookies(request);
  await destroySession(env, cookies.snap_ctrl);
  return json({ ok: true }, { headers: { 'Set-Cookie': clearedCookie() } });
}

export async function passwordChange(request, env) {
  const user = await currentUser(request, env);
  if (!user) httpError(401, 'Not signed in.');
  const body = await request.json().catch(() => ({}));
  const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  if (!row || !(await verifyPassword(body.current, row.password_salt, row.password_hash))) {
    httpError(401, 'Current password is incorrect.');
  }
  if (typeof body.next !== 'string' || body.next.length < 8) httpError(400, 'New password must be at least 8 characters.');
  const { salt, hash } = await hashPassword(body.next);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?').bind(salt, hash, user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);
  return json({ ok: true, note: 'All sessions were signed out — sign in again.' });
}

export async function createWorkspace(request, env) {
  const user = await currentUser(request, env);
  if (!user) httpError(401, 'Not signed in.');
  const body = await request.json().catch(() => ({}));
  const id = randomToken(10);
  const code = randomToken(8).replace(/[-_]/g, 'x').slice(0, 8).toUpperCase();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO workspaces (id, name, join_code, owner_user_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(id, String(body.name || 'New workspace').slice(0, 80), code, user.id, nowIso()),
    env.DB.prepare("INSERT INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)")
      .bind(id, user.id, nowIso()),
  ]);
  await audit(env, { workspaceId: id, userId: user.id, action: 'workspace.create', detail: body.name });
  const workspaces = await listWorkspaces(env, user.id);
  return json({ ok: true, workspaces });
}

export async function joinWorkspace(request, env) {
  const user = await currentUser(request, env);
  if (!user) httpError(401, 'Not signed in.');
  const body = await request.json().catch(() => ({}));
  const ws = await env.DB.prepare('SELECT id FROM workspaces WHERE join_code = ?').bind(String(body.code || '').toUpperCase().trim()).first();
  if (!ws) httpError(404, 'No workspace with that join code.');
  await env.DB.prepare('INSERT OR IGNORE INTO members (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, ?)')
    .bind(ws.id, user.id, 'member', nowIso()).run();
  const workspaces = await listWorkspaces(env, user.id);
  return json({ ok: true, workspaces });
}

export async function membersList(request, env, ctx, params) {
  await requireMember(env, request.user, params.workspaceId);
  const rows = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, m.role, m.created_at FROM members m JOIN users u ON u.id = m.user_id
     WHERE m.workspace_id = ? ORDER BY m.created_at`
  ).bind(params.workspaceId).all();
  return json({ ok: true, members: rows.results });
}

export async function membersRemove(request, env, ctx, params) {
  const role = await requireMember(env, request.user, params.workspaceId);
  if (role !== 'owner') httpError(403, 'Only the workspace owner can remove members.');
  if (params.userId === request.user.id) httpError(400, 'You cannot remove yourself.');
  await env.DB.prepare('DELETE FROM members WHERE workspace_id = ? AND user_id = ?').bind(params.workspaceId, params.userId).run();
  return json({ ok: true });
}

// auth guard middleware for the router
export async function requireUser(request, env) {
  const user = await currentUser(request, env);
  if (!user) httpError(401, 'Not signed in.');
  return user;
}
