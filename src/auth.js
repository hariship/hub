// Password login for the phone/remote port (the laptop's own port 7777 stays open to localhost only).
// Sessions are random tokens in an HttpOnly cookie; only their SHA-256 hashes are stored on disk.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hubPath } from './paths.js';

const SESSIONS_FILE = hubPath('sessions.json');
const SESSION_DAYS = 180;
const COOKIE = 'hub_session';
const MAX_FAILS = 5;            // wrong passwords allowed…
const FAIL_WINDOW_MS = 15 * 60_000; // …per 15 minutes, then logins are refused until the window passes

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
export const configured = () => (process.env.HUB_PASSWORD || '').length >= 8;

function load() { try { return JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8')); } catch { return {}; } }
function save(s) { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(s), { mode: 0o600 }); }

function tokenFrom(req) {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
  return m ? m[1] : null;
}

// Sessions remember which password they logged in with; changing HUB_PASSWORD logs out every phone.
const pwTag = () => sha('hub-pw:' + (process.env.HUB_PASSWORD || '')).toString('hex').slice(0, 16);

export function isAuthed(req) {
  const t = tokenFrom(req);
  if (!t) return false;
  const s = load()[sha(t).toString('hex')];
  return !!s && typeof s === 'object' && s.exp > Date.now() && s.pw === pwTag();
}

// Drop expired sessions and ones from an older password.
export function cleanupSessions() {
  const s = load();
  let n = 0;
  for (const [k, v] of Object.entries(s)) {
    // Older logins were stored as a bare expiry time: keep them, tagged with the current password.
    if (typeof v === 'number' && v > Date.now()) { s[k] = { exp: v, pw: pwTag() }; n++; continue; }
    if (!v || typeof v !== 'object' || v.exp < Date.now() || v.pw !== pwTag()) { delete s[k]; n++; }
  }
  if (n) save(s);
  return n;
}

let fails = [];
export function tooManyFails() {
  fails = fails.filter((t) => Date.now() - t < FAIL_WINDOW_MS);
  return fails.length >= MAX_FAILS;
}

// Returns a Set-Cookie header value on success, null on a wrong password.
export function login(password) {
  if (!configured() || tooManyFails()) return null;
  const ok = crypto.timingSafeEqual(sha(password), sha(process.env.HUB_PASSWORD));
  if (!ok) { fails.push(Date.now()); return null; }
  const token = crypto.randomBytes(32).toString('base64url');
  const s = load();
  s[sha(token).toString('hex')] = { exp: Date.now() + SESSION_DAYS * 86_400_000, pw: pwTag() };
  save(s);
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}`;
}

export function logout(req) {
  const t = tokenFrom(req);
  if (t) { const s = load(); delete s[sha(t).toString('hex')]; save(s); }
  return `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}
