// Settings you can change from the Hub app (Settings tab) without editing files.
// Saved in ~/.hub/settings.json; anything not set there falls back to .env, then to the default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hubPath } from './paths.js';

const FILE = hubPath('settings.json');

// key: [env var, default, validate(value) → cleaned value or throw]
const num = (min, max) => (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`must be a number from ${min} to ${max}`);
  return Math.round(n);
};
export const SCHEMA = {
  autoReply:          ['WHATSAPP_AUTOREPLY', 'off', (v) => { if (!['on', 'dryrun', 'off'].includes(v)) throw new Error('must be on, dryrun or off'); return v; }],
  slackAutoReply:     ['SLACK_AUTOREPLY', 'off', (v) => { if (!['on', 'dryrun', 'off'].includes(v)) throw new Error('must be on, dryrun or off'); return v; }],
  dailyLimit:         ['AUTOREPLY_DAILY_LIMIT', 30, num(0, 1000)],        // 0 = no auto-replies at all
  repeatAfterMinutes: ['AUTOREPLY_REPEAT_MINUTES', 240, num(5, 24 * 60)],
  replyDelayMin:      ['AUTOREPLY_DELAY_MIN_SECONDS', 3, num(0, 60)],
  replyDelayMax:      ['AUTOREPLY_DELAY_MAX_SECONDS', 8, num(0, 120)],
  activePauseMinutes: ['AUTOREPLY_ACTIVE_PAUSE_MINUTES', 15, num(0, 24 * 60)],
  lateMinutes:        ['AUTOREPLY_MAX_DELAY_MINUTES', 15, num(1, 24 * 60)],
  unknownNumbers:     [null, false, (v) => v === true || v === 'true'],
  inboxKeepDays:      ['INBOX_KEEP_DAYS', 30, num(0, 3650)],             // 0 = keep forever
  inboxMaxMessages:   ['INBOX_MAX_MESSAGES', 5000, num(1, 100000)],
  financeMonths:      ['FINANCE_MONTHS', 1, num(1, 2)],                   // months kept, incl. this one (1 or 2)
};

let cache = null;
function saved() {
  if (cache) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = {}; }
  return cache;
}

// fallback: a value from another config file (e.g. autoreply.json) used before the default.
export function get(key, fallback) {
  const [env, def, check] = SCHEMA[key];
  const s = saved();
  if (s[key] !== undefined) return s[key];
  if (env && process.env[env] !== undefined && process.env[env] !== '') { try { return check(process.env[env]); } catch {} }
  return fallback ?? def;
}

export function all(fallbacks = {}) {
  return Object.fromEntries(Object.keys(SCHEMA).map((k) => [k, get(k, fallbacks[k])]));
}

// Validate and save a partial update; returns the cleaned values or throws with the field name.
export function update(patch) {
  const clean = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!SCHEMA[k]) throw new Error(`unknown setting ${k}`);
    try { clean[k] = SCHEMA[k][2](v); } catch (e) { throw new Error(`${k} ${e.message}`); }
  }
  const next = { ...saved(), ...clean };
  if (next.replyDelayMax !== undefined && next.replyDelayMin !== undefined && next.replyDelayMax < next.replyDelayMin) {
    throw new Error('the longest reply delay must be at least the shortest');
  }
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, FILE);
  cache = next;
  return clean;
}
