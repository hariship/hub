// Hub: POST /preset/:name applies a preset to every target.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import * as slack from './slack.js';
import * as whatsapp from './whatsapp.js';
import * as slackReply from './slackreply.js';
import * as calendar from './calendar.js';
import * as auth from './auth.js';
import { computeAutoEnd } from './autoend.js';
import * as settings from './settings.js';
import * as finance from './finance/store.js';
import * as gmail from './finance/gmail.js';
import { HUB_DIR, hubPath } from './paths.js';

// puppeteer throws from its own timers when WhatsApp tears the page down (e.g. on a
// phone-side logout): "detached Frame", "Target closed". Log those instead of crashing.
const BENIGN_PUPPETEER = /detached Frame|Target closed|Session closed|Execution context was destroyed/;
process.on('unhandledRejection', (e) => console.error('[hub] unhandled rejection:', e?.message || e));
process.on('uncaughtException', (e) => {
  if (BENIGN_PUPPETEER.test(e?.message || '')) return console.error('[hub] ignored puppeteer error:', e.message);
  console.error('[hub] fatal:', e); process.exit(1);
});

const PORT = Number(process.env.PORT || 7777);
// Second port for the phone app (via `tailscale serve`): always behind the password.
const REMOTE_PORT = Number(process.env.REMOTE_PORT || 7778);
const ROOT = path.dirname(new URL(import.meta.url).pathname);
// Your config lives in presets.json / autoreply.json (not committed); the *.example.json files are the templates.
export function configFile(name) {
  const own = path.join(ROOT, '..', `${name}.json`);
  return fs.existsSync(own) ? own : path.join(ROOT, '..', `${name}.example.json`);
}
const presets = JSON.parse(fs.readFileSync(configFile('presets'), 'utf8'));
// Times in messages use the Mac's time zone and LOCALE (e.g. en-GB, en-US) if set.
const fmtTime = (t) => new Date(t).toLocaleTimeString(process.env.LOCALE || undefined, { hour: 'numeric', minute: '2-digit' });
const STATE_DIR = HUB_DIR;
const STATE_FILE = path.join(STATE_DIR, 'state.json');

fs.mkdirSync(STATE_DIR, { recursive: true });
let state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : { preset: null };

let busy = Promise.resolve(); // serialise presses so they can't interleave

const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
const refreshMenuBar = () => execFile('open', ['-g', 'swiftbar://refreshplugin?name=hub'], () => {});

async function runTarget(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    return { target: name, ok: true, ms: Date.now() - t0 };
  } catch (e) {
    return { target: name, ok: false, ms: Date.now() - t0, error: e.message };
  }
}

// WhatsApp may need ~15 s to start Chrome, so it runs behind Slack.
// Only the latest press matters: presses made while it's busy collapse into one.
let waWanted = null;
let waRunning = false;
// A preset with a real end time (calendar meetings): Slack expiry/DND and WhatsApp
// expiry all run until the meeting ends instead of the preset's default minutes.
function effectivePreset(name, endsAt) {
  const p = structuredClone(presets[name]);
  if (!endsAt) return p;
  const mins = Math.max(1, Math.ceil((endsAt - Date.now()) / 60_000));
  const fix = (c) => c && Object.assign(c, { expireMinutes: mins, dndMinutes: c.dndMinutes ? mins : 0 });
  fix(p.slack);
  Object.values(p.slackByWorkspace || {}).forEach(fix);
  if (p.whatsapp) p.whatsapp.minutes = mins;
  return p;
}

// Short note for someone who already got a reply under a different status, unless the
// preset sets its own "changed" text: "🗓️ She's in a meeting until 3 PM. …" → "🗓️ Update: she's in a meeting until 3 PM. Your message is logged."
export function changedText(full) {
  if (!full) return null;
  const m = full.match(/^(\P{L}*?)\s*(\p{L}.*?[.!?])(?:\s|$)/u);
  if (!m) return full;
  const [, lead, first] = m;
  return `${lead ? lead + ' ' : ''}Update: ${first[0].toLowerCase()}${first.slice(1)} Your message is logged.`;
}
function autoReplyFor(name, since = Date.now(), endsAt = null) {
  const w = presets[name]?.whatsapp;
  if (!w?.autoReply) return null;
  const untilAt = endsAt || since + (w.minutes || 60) * 60_000;
  const until = fmtTime(untilAt);
  const fill = (t) => (t ? t.replace('{until}', until) : null);
  // Wording that names a time is never sent once that time has passed.
  const expiresAt = [w.autoReply, w.followUp, w.changed].some((t) => t?.includes('{until}')) ? untilAt : null;
  return { preset: name, expiresAt, text: fill(w.autoReply), followUp: fill(w.followUp), changed: fill(w.changed) || changedText(fill(w.autoReply)) };
}

async function drainWhatsApp() {
  if (waRunning) return;
  waRunning = true;
  while (waWanted) {
    const { name, endsAt } = waWanted; waWanted = null;
    // Chrome may take seconds to load; if a newer press arrived meanwhile, skip this one.
    try { await whatsapp.ensureReady(); } catch {}
    if (waWanted) continue;
    const w = effectivePreset(name, endsAt).whatsapp;
    const r = await runTarget('whatsapp', () => whatsapp.setAbout(w.about, w.emoji, w.minutes));
    if (waWanted) continue; // superseded by a newer press; apply that instead
    if (state.preset === name) {
      state.results = state.results.map((x) => (x.target === 'whatsapp' ? r : x));
      saveState();
    }
    console.log(`[${new Date().toISOString()}] ${name} whatsapp=${r.ok ? 'ok' : r.error} ${r.ms}ms`);
    refreshMenuBar();
  }
  waRunning = false;
}

// opts.source: 'manual' (key/menu/command) | 'calendar' | 'calendar-restore'
// opts.endsAt: ms timestamp for presets that should end at a fixed time
const autoEndFor = (name, from) => computeAutoEnd(presets[name], from);

async function apply(name, opts = {}) {
  // A manual press of a self-ending preset gets its end time (Slack/WhatsApp expiry follow it).
  const end = (opts.source || 'manual') === 'manual' && !opts.endsAt ? autoEndFor(name) : null;
  if (end) opts = { ...opts, endsAt: end.at };
  const prev = state.preset && state.preset !== name && !presets[state.preset]?.endsAfterMinutes && !presets[state.preset]?.endsAt
    ? state.preset : (state.prev || null);
  const preset = effectivePreset(name, opts.endsAt);
  const started = Date.now();
  // Mark as pending so the menu bar can show ⏳ while Slack rate-limits us.
  state = { ...state, pending: name };
  saveState();

  const results = await Promise.all(
    slack.workspaces().map((ws) => {
      // Per-workspace presets (e.g. working in one workspace, away in the other).
      const cfg = preset.slackByWorkspace?.[ws] ?? preset.slack;
      if (!cfg) return { target: `slack:${ws}`, ok: false, ms: 0, error: `preset has no Slack settings for ${ws}` };
      return runTarget(`slack:${ws}`, () => slack.applyPreset(ws, cfg));
    }),
  );
  const withWhatsApp = whatsapp.enabled() && preset.whatsapp;
  if (withWhatsApp) results.push({ target: 'whatsapp', ok: null, pending: true });

  state = {
    preset: name, label: preset.label, at: new Date().toISOString(), totalMs: Date.now() - started, results,
    source: opts.source || 'manual',
    until: opts.endsAt ? new Date(opts.endsAt).toISOString() : undefined,
    prev: prev || undefined,
    autoEnd: end ? { at: new Date(end.at).toISOString(), then: end.then === 'previous' ? (prev && presets[prev] ? prev : 'in') : end.then } : undefined,
  };
  saveState();
  console.log(`[${state.at}] ${name} in ${state.totalMs}ms`, results.map((r) => `${r.target}=${r.ok === null ? 'pending' : r.ok ? 'ok' : r.error}`).join(' '));

  keepAwake(!!preset.keepAwake);
  slackReply.setStatus(name, preset, { until: opts.endsAt, workspaces: slack.workspaces() });
  // The reply wording switches right away, even if WhatsApp itself is slow or offline.
  if (withWhatsApp) whatsapp.setAutoReply(autoReplyFor(name, Date.now(), opts.endsAt)).catch((e) => console.error('[whatsapp] auto-reply', e.message));
  if (withWhatsApp) { waWanted = { name, endsAt: opts.endsAt }; drainWhatsApp(); }
  return state;
}

// Sleep preset: stop the Mac from idle-sleeping so WhatsApp keeps auto-replying overnight.
// caffeinate -i (no idle sleep) -s (no system sleep while on power); closing the lid still sleeps.
let caffeinate = null;
function keepAwake(on) {
  if (on && !caffeinate) {
    caffeinate = spawn('/usr/bin/caffeinate', ['-i', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
    caffeinate.on('exit', () => { caffeinate = null; });
    console.log('[hub] keeping the Mac awake');
  } else if (!on && caffeinate) { caffeinate.kill(); caffeinate = null; console.log('[hub] Mac may sleep again'); }
}

function queueApply(name, opts) {
  const run = busy.then(() => apply(name, opts));
  busy = run.catch(() => {});
  return run;
}

// Updates that failed because of the network are tried again until they work or the status changes.
// Other errors (expired cookie, not linked) need you, so they are left alone.
const NETWORK_ERROR = /fetch failed|timed out|timeout|aborted|didn't load|ERR_[A-Z_]+|ENOTFOUND|ECONN|EAI_AGAIN|ENETUNREACH/i;
export const canRetry = (r) => r.ok === false && NETWORK_ERROR.test(r.error || '');
async function retryFailed() {
  const name = state.preset;
  if (!presets[name] || state.pending || !state.results?.some(canRetry)) return;
  const endsAt = state.until ? Date.parse(state.until) : undefined;
  if (endsAt && Date.now() >= endsAt) return; // about to change anyway
  const gone = endsAt ? 0 : Math.floor((Date.now() - Date.parse(state.at)) / 60_000);
  const left = (m) => (m > 0 ? m - gone : m); // a 60 min status retried after 20 min runs 40 more
  const preset = effectivePreset(name, endsAt);
  for (const old of state.results.filter((r) => canRetry(r) && r.target.startsWith('slack:'))) {
    const ws = old.target.slice(6);
    const base = preset.slackByWorkspace?.[ws] ?? preset.slack;
    if (!base || (base.expireMinutes > 0 && left(base.expireMinutes) <= 0)) continue;
    const r = await runTarget(old.target, () => slack.applyPreset(ws, { ...base, expireMinutes: left(base.expireMinutes), dndMinutes: Math.max(0, left(base.dndMinutes || 0)) }));
    state.results = state.results.map((x) => (x.target === r.target ? r : x));
    if (r.ok) console.log(`[hub] retry: ${name} ${r.target}=ok`);
  }
  const w = preset.whatsapp;
  if (w && whatsapp.enabled() && !waRunning && state.results.some((r) => r.target === 'whatsapp' && canRetry(r)) && !(w.minutes > 0 && left(w.minutes) <= 0)) {
    waWanted = { name, endsAt: endsAt ?? (w.minutes > 0 ? Date.parse(state.at) + w.minutes * 60_000 : undefined) };
    drainWhatsApp();
  }
  saveState();
  refreshMenuBar();
}

// ---- calendar → Meeting ---------------------------------------------------
// Only these get switched to Meeting automatically; Away/Out/Meeting you chose are left alone.
// Presets with "calendarOverridable": true are switched to Meeting during meetings; others are left alone.
const calOverridable = (name) => !!presets[name]?.calendarOverridable;
const CAL_FILE = path.join(STATE_DIR, 'calendar-state.json');
let cal = fs.existsSync(CAL_FILE) ? JSON.parse(fs.readFileSync(CAL_FILE, 'utf8')) : {};
cal = { active: null, activeEnd: null, prev: null, handled: [], ...cal };
const saveCal = () => fs.writeFileSync(CAL_FILE, JSON.stringify(cal, null, 2));
const calendarOn = () => process.env.CALENDAR_SYNC !== '0'
  && (calendar.icsSources().length > 0 || fs.existsSync(calendar.MAC_FILE));
let calSnap = null;

async function calendarTick() {
  if (!calendarOn()) return;
  await calendar.refreshIcs();
  const snap = calSnap = calendar.snapshot();
  const cur = snap.current;

  if (cal.active) {
    if (state.source !== 'calendar') { // you pressed something during the meeting: you're in charge now
      console.log('[calendar] manual change during meeting; calendar steps back');
      Object.assign(cal, { active: null, activeEnd: null, prev: null }); saveCal();
      return;
    }
    if (cur && Math.abs(cur.end - cal.activeEnd) > 60_000) { // back-to-back / rescheduled: move the end
      console.log(`[calendar] meeting now ends ${fmtTime(cur.end)} [${cur.source}]`);
      cal.activeEnd = cur.end; saveCal();
      await queueApply('meeting', { source: 'calendar', endsAt: cur.end });
    } else if (!cur) {
      const back = cal.prev || 'in';
      console.log(`[calendar] meeting over → ${back}`);
      Object.assign(cal, { active: null, activeEnd: null, prev: null }); saveCal();
      await queueApply(back, { source: 'calendar-restore' });
    }
    return;
  }

  if (!cur || cal.handled.includes(cur.key)) return;
  cal.handled = [...cal.handled, cur.key].slice(-100);
  if (!calOverridable(state.preset)) {
    console.log(`[calendar] meeting started [${cur.source}] but you're on ${state.preset}; leaving it`);
    saveCal();
    return;
  }
  console.log(`[calendar] meeting started [${cur.source}] until ${fmtTime(cur.end)}; ${state.preset} → meeting`);
  Object.assign(cal, { active: cur.key, activeEnd: cur.end, prev: state.preset }); saveCal();
  await queueApply('meeting', { source: 'calendar', endsAt: cur.end });
}

// Free space where the hub keeps its files (a full disk broke WhatsApp once).
function diskFreeGB() {
  try { const st = fs.statfsSync(STATE_DIR); return Math.round((st.bavail * st.bsize) / 1e8) / 10; } catch { return null; }
}
const INBOX_SEEN_FILE = path.join(STATE_DIR, 'inbox-seen.json');
// Read state: `at` = "mark all read" time, `chats` = when each conversation was last opened.
function inboxSeen() {
  try { const j = JSON.parse(fs.readFileSync(INBOX_SEEN_FILE, 'utf8')); return { at: j.at || null, chats: j.chats || {} }; }
  catch { return { at: null, chats: {} }; }
}
const chatKey = (e) => (e.self ? '__self' : e.chat);
function lastRead(seen, key) { return Math.max(Date.parse(seen.at || 0) || 0, Date.parse(seen.chats[key] || 0) || 0); }
// Unread messages from people on your list (badges on the Inbox tab and the menu bar).
function inboxUnseen() {
  const seen = inboxSeen();
  return whatsapp.readInbox().filter((e) => e.action !== 'ignore' && !e.self && Date.parse(e.at) > lastRead(seen, chatKey(e))).length;
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

const STATIC = {
  '/app': ['app.html', 'text/html; charset=utf-8'],
  '/inbox': ['inbox.html', 'text/html; charset=utf-8'],
  '/settings': ['settings.html', 'text/html; charset=utf-8'],
  '/finance': ['finance.html', 'text/html; charset=utf-8'],
  '/theme.css': ['web/theme.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['web/manifest.webmanifest', 'application/manifest+json'],
  '/icon-180.png': ['web/icon-180.png', 'image/png'],
  '/icon-512.png': ['web/icon-512.png', 'image/png'],
};
function sendStatic(res, route) {
  const [file, type] = STATIC[route];
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': route.endsWith('.png') ? 'max-age=86400' : 'no-cache' });
  res.end(fs.readFileSync(path.join(ROOT, file)));
}

async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && url.pathname === '/') { res.writeHead(303, { Location: '/app' }); return res.end(); }
      if (req.method === 'GET' && STATIC[url.pathname]) return sendStatic(res, url.pathname);
      const m = url.pathname.match(/^\/preset\/([a-z0-9-]+)$/);
      if (req.method === 'POST' && m) {
        if (!presets[m[1]]) return send(res, 404, { error: `unknown preset ${m[1]}`, presets: Object.keys(presets) });
        return send(res, 200, await queueApply(m[1], { source: 'manual' }));
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        return send(res, 200, {
          ...state,
          inboxUnseen: whatsapp.enabled() ? inboxUnseen() : 0,
          diskFreeGB: diskFreeGB(),
          whatsapp: whatsapp.enabled() ? { ...whatsapp.status(), autoReply: whatsapp.autoReplyMode(), autoReplyLog: whatsapp.autoReplyLog.slice(0, 5) } : undefined,
          slackAutoReply: { mode: settings.get('slackAutoReply'), log: slackReply.recent() },
          calendar: calendarOn() && calSnap ? {
            current: calSnap.current, next: calSnap.next, auto: !!cal.active, returnTo: cal.prev,
            sources: calSnap.sources.map(({ name, ok, error }) => ({ name, ok, error })),
          } : undefined,
        });
      }
      if (req.method === 'GET' && url.pathname === '/calendar') {
        await calendar.refreshIcs(url.searchParams.has('refresh'));
        return send(res, 200, { ...calendar.snapshot(), state: cal });
      }
      if (req.method === 'GET' && url.pathname === '/whatsapp') {
        whatsapp.start(); // opening the link page boots Chrome so a QR (or ✅) appears
        // Live QR page: polls so the code never goes stale like a saved image does.
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end(`<!doctype html><meta charset=utf-8><title>Link WhatsApp</title>
<body style="font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0">
<div style="text-align:center"><h2 id=h>Link WhatsApp</h2><img id=q style="background:#fff;padding:12px;border-radius:8px;display:none">
<p id=t>WhatsApp → Settings → Linked devices → Link a device</p></div>
<script>async function tick(){const s=await (await fetch('/status')).json();const w=s.whatsapp||{};
const q=document.getElementById('q');
if(w.state==='qr'){q.src='/whatsapp/qr.png?'+Date.now();q.style.display='block'}else{q.style.display='none'}
if(w.state==='ready'){document.getElementById('h').textContent='✅ Linked'+(w.detail?' as '+w.detail:'');document.getElementById('t').textContent='You can close this tab.'}
else if(w.state!=='qr'){document.getElementById('t').textContent='WhatsApp: '+w.state+(w.detail?' — '+w.detail:'')}}
tick();setInterval(tick,3000)</script>`);
      }
      if (req.method === 'GET' && url.pathname === '/whatsapp/qr.png') {
        if (!fs.existsSync(whatsapp.QR_FILE)) return send(res, 404, { error: 'no QR right now' });
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(whatsapp.QR_FILE));
      }
      if (req.method === 'GET' && url.pathname === '/inbox.json') {
        return send(res, 200, {
          entries: whatsapp.readInbox(), seen: inboxSeen(), keepDays: whatsapp.inboxSettings().keepDays,
          current: { preset: state.preset, label: state.label, at: state.at },
          presets: Object.fromEntries(Object.entries(presets).map(([k, v]) => [k, v.label])),
          colors: Object.fromEntries(Object.entries(presets).map(([k, v]) => [k, v.color || null])),
        });
      }
      if (req.method === 'GET' && url.pathname === '/finance.json') {
        return send(res, 200, { ...finance.summary(url.searchParams.get('month') || undefined), gmail: gmail.status(), keepFrom: finance.keepFrom() });
      }
      // Google sign-in happens on this Mac (Google redirects back to 127.0.0.1).
      if (req.method === 'GET' && url.pathname === '/finance/google/start') {
        try { res.writeHead(302, { Location: gmail.authUrl(req.headers['x-forwarded-host'] || req.headers.host) }); return res.end(); }
        catch (e) { res.writeHead(303, { Location: '/settings?gmail=' + encodeURIComponent(e.message) }); return res.end(); }
      }
      if (req.method === 'GET' && url.pathname === '/finance/google/callback') {
        let msg = 'connected';
        try {
          const email = await gmail.handleCallback(url.searchParams);
          console.log(`[finance] gmail connected (${email})`);
          finance.syncEmail().catch((e) => console.error('[finance] gmail', e.message));
        } catch (e) { msg = e.message; console.error('[finance] google sign-in', e.message); }
        res.writeHead(303, { Location: '/settings?gmail=' + encodeURIComponent(msg) }); return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/finance/google/disconnect') { gmail.disconnect(); return send(res, 200, gmail.status()); }
      if (req.method === 'POST' && url.pathname === '/finance/sync') {
        try { return send(res, 200, await finance.syncEmail()); } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/finance/rebuild') {
        try { const r = await finance.rebuild(); console.log(`[finance] recalculated from ${r.from}: ${r.txns} transactions`); return send(res, 200, r); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      const ft = url.pathname.match(/^\/finance\/txn\/([a-f0-9]{20})$/);
      if (req.method === 'POST' && ft) {
        let body; try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'send JSON' }); }
        try { return send(res, 200, finance.setCategory(ft[1], body.category, { learn: body.learn !== false })); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (req.method === 'POST' && url.pathname === '/finance/upload') {
        // Raw file body; the name tells us the format. Saved into ~/.hub/finance/statements, then imported.
        const name = path.basename(url.searchParams.get('name') || '').replace(/[^\w.() -]/g, '_');
        if (!/\.(xls|xlsx|csv)$/i.test(name)) return send(res, 400, { error: 'upload a .xls, .xlsx or .csv statement' });
        const buf = await readBuffer(req, 15 * 1024 * 1024);
        const dest = path.join(finance.STATEMENTS_DIR, name);
        fs.writeFileSync(dest, buf, { mode: 0o600 });
        try { const r = finance.importFile(dest); console.log(`[finance] imported ${name}: ${r.added} new of ${r.read}`); return send(res, 200, r); }
        catch (e) { fs.rmSync(dest, { force: true }); return send(res, 400, { error: e.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/settings.json') {
        return send(res, 200, { values: settings.all(whatsapp.settingsFallbacks()), repliesToday: whatsapp.repliesToday(), whatsapp: whatsapp.status().state });
      }
      if (req.method === 'POST' && url.pathname === '/settings') {
        let patch;
        try { patch = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'send JSON' }); }
        try { settings.update(patch); } catch (e) { return send(res, 400, { error: e.message }); }
        console.log(`[hub] settings changed: ${Object.keys(patch).join(', ')}`);
        if ('slackAutoReply' in patch) slackReply.modeChanged();
        if ('autoReply' in patch) whatsapp.autoReplySwitched().catch((e) => console.error('[whatsapp]', e.message));
        if ('inboxKeepDays' in patch || 'inboxMaxMessages' in patch) whatsapp.cleanupInbox();
        return send(res, 200, { values: settings.all(whatsapp.settingsFallbacks()), repliesToday: whatsapp.repliesToday(), whatsapp: whatsapp.status().state });
      }
      if (req.method === 'POST' && url.pathname === '/inbox/seen') {
        // {chat: "<name>"} marks one conversation read; no body marks everything read.
        let body = {}; try { body = JSON.parse((await readBody(req)) || '{}'); } catch {}
        const seen = inboxSeen(), now = new Date().toISOString();
        if (body.chat) seen.chats[String(body.chat).slice(0, 200)] = now;
        else { seen.at = now; seen.chats = {}; }
        fs.writeFileSync(INBOX_SEEN_FILE, JSON.stringify(seen));
        refreshMenuBar();
        return send(res, 200, { seen, unseen: inboxUnseen() });
      }
      if (req.method === 'GET' && url.pathname === '/whatsapp/debug') {
        return send(res, 200, await whatsapp.debugShot(path.join(STATE_DIR, 'whatsapp-debug.png')));
      }
      if (req.method === 'POST' && url.pathname === '/whatsapp/selftest' && process.env.WHATSAPP_AUTOREPLY_SELFTEST === '1') {
        await whatsapp.sendToSelf('/autoreply-test ' + new Date().toISOString());
        return send(res, 200, { sent: true });
      }
      if (req.method === 'GET' && url.pathname === '/presets') return send(res, 200, presets);
      if (req.method === 'GET' && url.pathname === '/verify') {
        const out = {};
        await Promise.all(slack.workspaces().map(async (ws) => {
          try { out[ws] = await slack.readBack(ws); } catch (e) { out[ws] = { error: e.message }; }
        }));
        if (whatsapp.enabled()) {
          try { out.whatsapp = await whatsapp.readAbout(); } catch (e) { out.whatsapp = { error: e.message }; }
        }
        return send(res, 200, out);
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 500, { error: e.message });
    }
}

// ---- phone / remote port ----------------------------------------------------
// Only a short allow-list is reachable here, and only after logging in. The WhatsApp QR,
// debug and calendar endpoints are never exposed: a QR scan from a stranger would link
// your WhatsApp to them.
const REMOTE_OPEN = new Set(['/theme.css', '/manifest.webmanifest', '/icon-180.png', '/icon-512.png']);
const REMOTE_PAGES = new Set(['/', '/app', '/inbox', '/settings', '/finance', '/finance/google/start', '/finance/google/callback']);
const REMOTE_API = new Set(['GET /status', 'GET /presets', 'GET /inbox.json', 'POST /inbox/seen', 'GET /settings.json', 'POST /settings',
  'GET /finance.json', 'POST /finance/upload', 'POST /finance/sync', 'POST /finance/rebuild', 'POST /finance/google/disconnect']);

function loginPage(res, code = 200, error = '') {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(fs.readFileSync(path.join(ROOT, 'web', 'login.html'), 'utf8').replace('<!--ERROR-->', error));
}
function readBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('file too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
  });
}
function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > limit) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(b));
  });
}

async function handleRemote(req, res) {
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (!auth.configured()) { res.writeHead(503, { 'Content-Type': 'text/plain' }); return res.end('Set HUB_PASSWORD (8+ characters) in .env to use the phone app.'); }
    if (url.pathname === '/login') {
      if (req.method !== 'POST') return loginPage(res);
      if (auth.tooManyFails()) return loginPage(res, 429, 'Too many tries. Wait 15 minutes.');
      const password = new URLSearchParams(await readBody(req)).get('password') || '';
      const cookie = auth.login(password);
      if (!cookie) {
        console.log('[remote] failed login');
        return loginPage(res, 401, auth.tooManyFails() ? 'Too many tries. Wait 15 minutes.' : 'Wrong password.');
      }
      console.log('[remote] login ok');
      res.writeHead(303, { 'Set-Cookie': cookie, Location: '/app' });
      return res.end();
    }
    if (url.pathname === '/logout') { res.writeHead(303, { 'Set-Cookie': auth.logout(req), Location: '/login' }); return res.end(); }
    if (req.method === 'GET' && REMOTE_OPEN.has(url.pathname)) return sendStatic(res, url.pathname);

    const isPreset = req.method === 'POST' && (/^\/preset\/[a-z0-9-]+$/.test(url.pathname) || /^\/finance\/txn\/[a-f0-9]{20}$/.test(url.pathname));
    const isPage = req.method === 'GET' && REMOTE_PAGES.has(url.pathname);
    const isApi = isPreset || REMOTE_API.has(`${req.method} ${url.pathname}`);
    if (!isPage && !isApi) return send(res, 404, { error: 'not found' });
    if (!auth.isAuthed(req)) {
      if (isPage) { res.writeHead(303, { Location: '/login' }); return res.end(); }
      return send(res, 401, { error: 'log in first' });
    }
    if (isPreset) console.log(`[remote] ${url.pathname} from phone`);
    return handle(req, res);
  } catch (e) {
    send(res, 500, { error: e.message });
  }
}

function portError(port) {
  return (e) => {
    if (e.code === 'EADDRINUSE') console.error(`[hub] port ${port} is already in use: is another hub running? Stop it, or set PORT / REMOTE_PORT in .env.`);
    else console.error(`[hub] port ${port}:`, e.message);
    process.exit(1);
  };
}
let listening = 0;
function onListening() {
  if (++listening < 2) return;
  // Both ports are ours, so no other hub is running: now it's safe to clear a Chrome left
  // behind by a previous hub that was killed hard (only Chrome using our own profile dir).
  try { execFileSync('pkill', ['-f', `${STATE_DIR}/whatsapp`]); console.log('cleaned up leftover WhatsApp Chrome'); } catch {}
  startup();
}
http.createServer(handle).on('error', portError(PORT))
  .listen(PORT, '127.0.0.1', () => { console.log(`hub on http://127.0.0.1:${PORT}  workspaces=${slack.workspaces().join(',') || '(none)'}`); onListening(); });
http.createServer(handleRemote).on('error', portError(REMOTE_PORT))
  .listen(REMOTE_PORT, '127.0.0.1', () => { console.log(`phone app on http://127.0.0.1:${REMOTE_PORT} (password ${auth.configured() ? 'set' : 'NOT set'})`); onListening(); });

function startup() {

if (whatsapp.alwaysOn()) whatsapp.start();
if (presets[state.preset]?.keepAwake) keepAwake(true);
// Restarted while a WhatsApp update was still pending (e.g. right after a key press)? Finish it.
if (whatsapp.enabled() && state.preset && state.results?.some((r) => r.target === 'whatsapp' && r.ok === null)) {
  console.log(`[whatsapp] finishing pending ${state.preset} after restart`);
  waWanted = { name: state.preset, endsAt: state.until ? Date.parse(state.until) : undefined };
  drainWhatsApp();
}
// Restarted while away? Keep auto-replying for the current preset.
if (state.preset && presets[state.preset]) {
  slackReply.setStatus(state.preset, effectivePreset(state.preset, state.until ? Date.parse(state.until) : undefined),
    { since: Date.parse(state.at) || Date.now(), until: state.until ? Date.parse(state.until) : null, workspaces: slack.workspaces() });
}
if (whatsapp.enabled() && state.preset && autoReplyFor(state.preset)) {
  // Use when the preset was pressed, so "in a meeting until …" doesn't shift on restart.
  whatsapp.setAutoReply(autoReplyFor(state.preset, Date.parse(state.at) || Date.now(), state.until ? Date.parse(state.until) : null)).catch((e) => console.error('[whatsapp] auto-reply resume', e.message));
}
// ---- housekeeping ---------------------------------------------------------
// At start and once a day: clear old inbox messages, old greetings and expired phone logins.
function housekeeping() {
  try {
    const removed = whatsapp.cleanupInbox();
    whatsapp.cleanupGreeted();
    slackReply.housekeeping();
    auth.cleanupSessions();
    const keepDays = settings.get('inboxKeepDays');
    if (removed) console.log(`[hub] inbox: cleared ${removed} message(s) older than ${keepDays} days`);
  } catch (e) { console.error('[hub] housekeeping', e.message); }
}
housekeeping();
setInterval(housekeeping, 24 * 3600_000);

// Finance: pick up statements dropped into ~/.hub/finance/statements.
function financeImport() {
  try { for (const r of finance.importFolder()) console.log(`[finance] ${r.file}: ${r.error || `${r.added} new of ${r.read}`}`); }
  catch (e) { console.error('[finance]', e.message); }
}
financeImport();
setInterval(financeImport, 5 * 60_000);
// Gmail alerts every 2 minutes while connected; drop months outside the window once a day.
const gmailTick = () => { if (gmail.status().connected) finance.syncEmail().catch((e) => console.error('[finance] gmail', e.message)); };
setTimeout(gmailTick, 5000);
setInterval(gmailTick, 2 * 60_000);
setInterval(() => { const n = finance.prune(); if (n) console.log(`[finance] dropped ${n} transaction(s) older than ${finance.keepFrom()}`); }, 6 * 3600_000);

// Self-ending presets (Sleep until 09:00, Meeting after 60 min…): switch when the time comes,
// also right after the Mac wakes up late.
setInterval(() => {
  const e = state.autoEnd;
  if (!e || state.pending || Date.now() < Date.parse(e.at)) return;
  if (!presets[e.then]) { state.autoEnd = undefined; saveState(); return; }
  console.log(`[hub] ${state.preset} ended at ${fmtTime(e.at)} → ${e.then}`);
  queueApply(e.then, { source: 'auto-end' }).then(refreshMenuBar).catch((err) => console.error('[hub] auto-end', err.message));
}, 30_000);

// Retries share the queue with presses, so they can't overwrite a newer status.
let retrying = false;
setInterval(() => {
  if (retrying || !state.results?.some(canRetry)) return;
  retrying = true;
  const run = busy.then(retryFailed).catch((e) => console.error('[hub] retry', e.message)).finally(() => { retrying = false; });
  busy = run;
}, 60_000);

// Check the calendar every 30 s (iCal feeds are re-downloaded at most every 2 min).
if (calendarOn()) console.log(`[calendar] watching: ${[...calendar.icsSources().map((x) => x.name), ...(fs.existsSync(calendar.MAC_FILE) ? ['mac'] : [])].join(', ')}`);
setTimeout(() => calendarTick().catch((e) => console.error('[calendar]', e.message)), 3000);
setInterval(() => calendarTick().catch((e) => console.error('[calendar]', e.message)), 30_000);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { await whatsapp.stop(); process.exit(0); });
}
