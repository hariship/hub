// Slack auto-reply, sent as you, to 1:1 DMs only (never channels, group DMs, threads or bots).
// Replies in a workspace only while your status there is away (presence "away" or DND on),
// so "working in one workspace, away in the other" answers only the away one.
//
// Mode: Settings tab or SLACK_AUTOREPLY = off | dryrun | on. Dry run logs what it would send.
// Wording per preset in presets.json → "slackReply": { "text": "...", "formal": "..." }
// ({until} = end time, {name} = their first name). People who get the formal wording, and
// people to never answer, go in autoreply.json → "slack": { "formal": [...], "skip": [...] }.
import fs from 'node:fs';
import { call } from './slack.js';
import * as settings from './settings.js';
import { hubPath } from './paths.js';

const POLL_MS = 60_000;
const DEFAULT_TEXT = "Hey! Stepped away for a bit, I'll get back to you soon.";
const DEFAULT_FORMAL = "Hi {name}, I've stepped away briefly and will get back to you shortly.";
const REPLIED_FILE = hubPath('slack-replied.json');

let active = null;        // { preset, since, until, workspaces: Set, text, formal }
let timer = null;
const me = new Map();     // workspace -> my user id
const people = new Map(); // `${ws}:${user}` -> { name, first, bot }
const seen = new Map();   // `${ws}:${channel}` -> last message ts handled
const log = [];
const watching = new Set(); // workspaces whose first check worked (logged once)           // recent decisions, newest first (shown in /status)
let replied = {};         // `${ws}:${user}` -> { at, preset }
try { replied = JSON.parse(fs.readFileSync(REPLIED_FILE, 'utf8')); } catch {}

const mode = () => settings.get('slackAutoReply');
const rules = () => {
  for (const f of ['../autoreply.json', '../autoreply.example.json']) {
    try { return JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8')).slack || {}; } catch {}
  }
  return {};
};
const norm = (s) => String(s || '').trim().toLowerCase();
const listed = (list, p) => (list || []).some((n) => norm(p.name).startsWith(norm(n)) || norm(p.first) === norm(n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function note(entry) {
  log.unshift({ at: new Date().toISOString(), ...entry });
  log.length = Math.min(log.length, 30);
  console.log(`[slack] auto-reply ${entry.action}: ${entry.who} @ ${entry.workspace}${entry.reason ? ` (${entry.reason})` : ''}`);
}
export const recent = () => log.slice(0, 10);

// Called on every status change. preset = the preset object (after end-time fixes), or null.
export function setStatus(name, preset, { since = Date.now(), until = null, workspaces = [] } = {}) {
  clearInterval(timer); timer = null; active = null; seen.clear(); watching.clear();
  if (!preset) return;
  const away = workspaces.filter((ws) => {
    const c = preset.slackByWorkspace?.[ws] ?? preset.slack;
    return c && (c.presence === 'away' || c.dndMinutes > 0);
  });
  if (!away.length) return;
  const r = preset.slackReply || {};
  active = { preset: name, since, until, workspaces: new Set(away), text: r.text || DEFAULT_TEXT, formal: r.formal || DEFAULT_FORMAL };
  if (mode() === 'off') return;
  timer = setInterval(() => poll().catch((e) => console.error('[slack] auto-reply', e.message)), POLL_MS);
  setTimeout(() => poll().catch((e) => console.error('[slack] auto-reply', e.message)), 5_000);
}
// After the mode changes in Settings.
export function modeChanged() {
  if (!active) return;
  const a = active;
  setStatus(a.preset, { slackReply: { text: a.text, formal: a.formal }, slack: { presence: 'away' } }, { since: a.since, until: a.until, workspaces: [...a.workspaces] });
}

async function person(ws, user) {
  const k = `${ws}:${user}`;
  if (!people.has(k)) {
    const u = (await call(ws, 'users.info', { user })).user || {};
    const name = u.profile?.real_name || u.real_name || u.profile?.display_name || u.name || user;
    people.set(k, { name, first: name.split(/\s+/)[0], bot: !!(u.is_bot || u.is_app_user || user === 'USLACKBOT') });
  }
  return people.get(k);
}

async function poll() {
  if (!active || mode() === 'off') return;
  for (const ws of active.workspaces) {
    if (rules().workspaces && !rules().workspaces.includes(ws)) continue;
    try { await pollWorkspace(ws); } catch (e) { console.error(`[slack] auto-reply ${ws}:`, e.message); }
  }
}

async function pollWorkspace(ws) {
  if (!me.has(ws)) me.set(ws, (await call(ws, 'auth.test')).user_id);
  const since = active.since / 1000;
  // client.counts is what Slack's own app uses for unread badges: one call covers every DM.
  const counts = await call(ws, 'client.counts', { thread_counts_by_channel: false });
  if (!watching.has(ws)) { watching.add(ws); console.log(`[slack] auto-reply (${mode()}) watching DMs in ${ws}: ${(counts.ims || []).length} conversations`); }
  for (const im of counts.ims || []) {
    const latest = Number(im.latest || 0);
    const key = `${ws}:${im.id}`;
    if (!im.has_unreads || latest <= since || latest <= Number(seen.get(key) || 0)) continue;
    const hist = await call(ws, 'conversations.history', { channel: im.id, oldest: Math.max(since, Number(seen.get(key) || 0)), limit: 10 });
    seen.set(key, latest);
    // Only plain messages from the other person, not in a thread.
    const msgs = (hist.messages || []).filter((m) => m.user && m.user !== me.get(ws) && !m.subtype && !m.bot_id && (!m.thread_ts || m.thread_ts === m.ts));
    if (!msgs.length) continue;
    const newest = msgs.reduce((a, b) => (Number(a.ts) > Number(b.ts) ? a : b));
    await maybeReply(ws, im.id, newest);
  }
}

async function maybeReply(ws, channel, msg) {
  const p = await person(ws, msg.user);
  const base = { workspace: ws, who: p.name };
  if (p.bot) return;
  const r = rules();
  if (listed(r.skip, p)) return note({ ...base, action: 'skip', reason: 'on the skip list' });
  const key = `${ws}:${msg.user}`;
  const last = replied[key];
  if (last && last.preset === active.preset && new Date(last.at).toDateString() === new Date().toDateString()) return note({ ...base, action: 'skip', reason: 'already told them today, status unchanged' });
  const gap = settings.get('repeatAfterMinutes') * 60_000;
  if (last && Date.now() - last.at < gap) return note({ ...base, action: 'skip', reason: `replied ${Math.round((Date.now() - last.at) / 60_000)} min ago` });
  const lateBy = Date.now() - Number(msg.ts) * 1000;
  if (lateBy > settings.get('lateMinutes') * 60_000) return note({ ...base, action: 'logged', reason: `${Math.round(lateBy / 60_000)} min old, no reply` });

  if (active.until && Date.now() >= active.until) return note({ ...base, action: 'logged', reason: 'status end time has passed, no reply' });

  const formal = listed(r.formal, p);
  let text = (formal ? active.formal : active.text).replaceAll('{name}', p.first);
  text = active.until
    ? text.replaceAll('{until}', new Date(active.until).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' }))
    : text.replace(/\s*(till|until)\s*\{until\}/g, ' right now'); // no known end time
  replied[key] = { at: Date.now(), preset: active.preset };
  try { fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied)); } catch {}
  if (mode() !== 'on') return note({ ...base, action: 'would-reply', reason: formal ? 'formal' : null, text });
  // A human-ish pause before answering.
  const lo = settings.get('replyDelayMin'), hi = Math.max(lo, settings.get('replyDelayMax'));
  await sleep((lo + Math.random() * (hi - lo)) * 1000);
  await call(ws, 'chat.postMessage', { channel, text });
  note({ ...base, action: 'replied', reason: formal ? 'formal' : null, text });
}

// Forget yesterday's replies (once a day from housekeeping).
export function housekeeping() {
  const day = new Date().toLocaleDateString('en-CA');
  for (const [k, v] of Object.entries(replied)) if (new Date(v.at).toLocaleDateString('en-CA') !== day) delete replied[k];
  try { fs.writeFileSync(REPLIED_FILE, JSON.stringify(replied)); } catch {}
}
