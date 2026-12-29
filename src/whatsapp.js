// WhatsApp adapter: a separate WhatsApp Web session (its own Chrome profile,
// linked once by QR) that sets the "About" text. Uses the installed Google Chrome.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import QRCode from 'qrcode';
import wweb from 'whatsapp-web.js';
import * as settings from './settings.js';
import { HUB_DIR, hubPath } from './paths.js';

const { Client, LocalAuth } = wweb;
const DIR = HUB_DIR;
export const QR_FILE = path.join(DIR, 'whatsapp-qr.png');
// Prefer a private "Chrome for Testing" in <data>/chrome (bin/install-chrome): macOS sees it as a
// different app, so the hidden WhatsApp browser never hijacks your own Chrome's Dock icon.
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = path.join(HUB_DIR, 'chrome', 'chrome');
  try {
    const builds = fs.readdirSync(root).filter((d) => d.startsWith('mac')).sort().reverse();
    for (const b of builds) {
      const exe = path.join(root, b, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing');
      const exe64 = exe.replace('chrome-mac-arm64', 'chrome-mac-x64');
      for (const e of [exe, exe64]) if (fs.existsSync(e)) return e;
    }
  } catch {}
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}
const CHROME = findChrome();

let client = null;
let state = 'off'; // off | starting | qr | syncing | ready | error
let detail = '';
let qrOpened = false;
let readyWaiters = [];
// Auto-reply while away: { text, since, preset } or null.
let autoReply = null;
// chatId -> { at, preset } of our last auto-reply. Kept across status changes, so someone
// who keeps chatting isn't sent a fresh reply every time the status flips.
// Saved to disk so a hub restart doesn't send everyone the same reply again.
const replied = new Map();
const REPLIED_FILE = hubPath('autoreply-replied.json');
function saveReplied() {
  try { fs.writeFileSync(REPLIED_FILE, JSON.stringify({ chats: Object.fromEntries(replied) })); } catch {}
}
function loadReplied() {
  try {
    const j = JSON.parse(fs.readFileSync(REPLIED_FILE, 'utf8'));
    for (const [k, v] of Object.entries(j.chats || {})) {
      replied.set(k, typeof v === 'number' ? { at: v, preset: j.preset } : v); // older file: plain times
    }
  } catch {}
}
loadReplied();
// Forget replies from before today: tomorrow everyone starts with the full message again.
function forgetOld() {
  const day = today();
  for (const [k, v] of replied) if (new Date(v.at).toLocaleDateString('en-CA') !== day) replied.delete(k);
}
// The greeting (autoreply.json "greeting") only on a person's first auto-reply of the day (Mac's time zone).
const GREETED_FILE = hubPath('autoreply-greeted.json');
const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
function greetedToday(key) {
  try { return JSON.parse(fs.readFileSync(GREETED_FILE, 'utf8'))[key] === today(); } catch { return false; }
}
function markGreeted(key) {
  let g = {}; try { g = JSON.parse(fs.readFileSync(GREETED_FILE, 'utf8')); } catch {}
  for (const k of Object.keys(g)) if (g[k] !== today()) delete g[k]; // forget earlier days
  g[key] = today();
  try { fs.writeFileSync(GREETED_FILE, JSON.stringify(g)); } catch {}
}
// Texts we just sent, so our own reply landing in the self chat isn't treated as a new message.
const recentlySent = new Set();
// Someone who writes again this long after our last reply gets another one.
const repeatAfterMs = () => settings.get('repeatAfterMinutes', rules().repeatAfterMinutes) * 60_000;
export const autoReplyMode = () => settings.get('autoReply'); // off | dryrun | on (Settings tab, or WHATSAPP_AUTOREPLY)
export const autoReplyLog = [];

// Audience rules from autoreply.json (names as saved on your phone, case-insensitive):
//   unknownNumbers — numbers not in your contacts (direct chats only)
//   nameEquals     — exact contact name, e.g. "CH"
//   namePrefix     — contact name starts with, e.g. "Family"
//   groups         — exact group names; replies once per group per away stretch
// Your list lives in autoreply.json (not committed); autoreply.example.json is the template.
function rulesFile() {
  const own = new URL('../autoreply.json', import.meta.url);
  return fs.existsSync(own) ? own : new URL('../autoreply.example.json', import.meta.url);
}
function rules() { return JSON.parse(fs.readFileSync(rulesFile(), 'utf8')); }
const norm = (x) => String(x || '').trim().toLowerCase();
export function audienceMatch(contact, r = rules()) {
  if (!contact.isMyContact) return settings.get('unknownNumbers', r.unknownNumbers) ? 'unknown number' : null;
  const saved = norm(contact.name);
  if (!saved) return null;
  if ((r.nameEquals || []).some((n) => norm(n) === saved)) return `contact "${contact.name}"`;
  // Prefixes ignore spaces, so "HK|" also matches "HK | Name" and "HK  |Name".
  const squash = (x) => norm(x).replace(/\s+/g, '');
  for (const p of r.namePrefix || []) if (squash(saved).startsWith(squash(p))) return `name starts with "${p}"`;
  return null;
}
export function groupMatch(groupName, r = rules()) {
  return (r.groups || []).some((g) => norm(g) === norm(groupName)) ? `group "${groupName}"` : null;
} // last few decisions, for /status and tests
let idleTimer = null;

// Right after a fresh QR link WhatsApp is still syncing your address book, so saved
// contacts briefly look like unknown numbers. Don't auto-reply to "unknown" senders
// until the sync has had time to finish.
const FRESH_LINK_GRACE_MS = Number(process.env.WHATSAPP_FRESH_LINK_GRACE_MINUTES ?? 30) * 60_000;
let sawQr = false;
let unknownOkAfter = 0;

// On demand by default: Chrome starts on a key press and closes after this much idle time.
// 0 = keep it running all the time.
const IDLE_MS = Number(process.env.WHATSAPP_IDLE_SECONDS ?? 120) * 1000;
const READY_TIMEOUT_MS = 90_000;

export const enabled = () => process.env.WHATSAPP_ENABLED === '1';
export const alwaysOn = () => IDLE_MS === 0;
export const status = () => ({ state, detail });

function settle(err) {
  const ws = readyWaiters; readyWaiters = [];
  for (const w of ws) err ? w.reject(err) : w.resolve();
}

export function start() {
  if (!enabled() || client) return;
  state = 'starting'; detail = '';
  client = new Client({
    authStrategy: new LocalAuth({ dataPath: path.join(DIR, 'whatsapp') }),
    // OmniboxEverywhere puts a search icon in the macOS menu bar, even when headless.
    puppeteer: { executablePath: CHROME, headless: true, args: ['--no-first-run', '--disable-features=OmniboxEverywhere'] },
  });

  client.on('qr', async (qr) => {
    sawQr = true;
    state = 'qr';
    detail = 'not linked: scan the QR (menu bar → WhatsApp)';
    await QRCode.toFile(QR_FILE, qr, { width: 360 });
    console.log(`[whatsapp] QR ready: ${QR_FILE}`);
    // A press can't wait for a human to scan; fail it now, keep Chrome up for linking.
    settle(new Error('WhatsApp not linked: scan the QR from the menu bar'));
    if (!qrOpened) { qrOpened = true; execFile('open', [`http://127.0.0.1:${process.env.PORT || 7777}/whatsapp`]); }
  });
  client.on('authenticated', () => {
    state = 'syncing'; detail = 'linked, loading';
    fs.rmSync(QR_FILE, { force: true });
    console.log('[whatsapp] authenticated');
  });
  client.on('message', (msg) => onIncoming(msg).catch((e) => console.error('[whatsapp] auto-reply', e)));
  // Your own "Message yourself" chat (handy for testing). Messages you send there come
  // from you, so they need message_create; once-per-status-change prevents reply loops.
  // You sending a message (from your phone or anywhere) means you're around: note it.
  client.on('message_create', (msg) => {
    if (msg.fromMe && !recentlySent.has(msg.body)) lastMine = Date.now();
  });
  client.on('message_create', async (msg) => {
    if (!msg.fromMe || !rules().selfChat || msg.body?.startsWith('/autoreply-test')) return;
    try {
      // The self chat may be addressed by your number (@c.us) or a privacy id (@lid),
      // so ask WhatsApp whether the chat's contact is you rather than comparing ids.
      const me = client.info?.wid?._serialized;
      const isSelfChat = msg.to === me || msg.to === msg.from || (await client.getContactById(msg.to))?.isMe;
      if (isSelfChat) await onIncoming(msg, { selfTest: true });
    } catch (e) { console.error('[whatsapp] self-chat check', e.message); }
  });
  if (process.env.WHATSAPP_AUTOREPLY_SELFTEST === '1') {
    // Test hook: a message to yourself starting with "/autoreply-test" is treated as incoming.
    client.on('message_create', (msg) => {
      if (msg.fromMe && msg.body?.startsWith('/autoreply-test')) onIncoming(msg, { selfTest: true }).catch(console.error);
    });
  }
  client.on('auth_failure', (m) => { state = 'error'; detail = `auth failure: ${m}`; settle(new Error(detail)); });
  client.on('ready', () => {
    state = 'ready';
    detail = client.info?.pushname || '';
    fs.rmSync(QR_FILE, { force: true });
    console.log(`[whatsapp] ready as ${detail}`);
    if (sawQr) {
      sawQr = false;
      unknownOkAfter = Date.now() + FRESH_LINK_GRACE_MS;
      console.log(`[whatsapp] fresh link: no auto-replies to unknown numbers for ${FRESH_LINK_GRACE_MS / 60_000} min while contacts sync`);
    }
    settle();
  });
  client.on('disconnected', async (reason) => {
    console.log(`[whatsapp] disconnected: ${reason}`);
    const c = client; client = null;
    try { await c?.destroy(); } catch {}
    state = reason === 'LOGOUT' ? 'error' : 'off';
    detail = reason === 'LOGOUT' ? 'unlinked from phone: relink from the menu bar' : '';
    qrOpened = false;
    settle(new Error(`WhatsApp disconnected: ${reason}`));
    if (alwaysOn() && reason !== 'LOGOUT') setTimeout(start, 5000);
  });

  watchForQr(client);
  client.initialize().then(() => {
    // If Chrome dies underneath us (killed, crashed), don't keep claiming "ready".
    const c = client;
    c?.pupBrowser?.on('disconnected', () => {
      if (client !== c) return; // we closed it on purpose
      console.log('[whatsapp] Chrome went away; restarting it if auto-reply needs it');
      client = null; state = 'off'; detail = '';
      if (autoReply && autoReplyMode() !== 'off') setTimeout(() => ensureReady().catch((e) => console.error('[whatsapp] restart', e.message)), 3000);
    });
  }).catch(async (e) => {
    // A failed start (e.g. no internet) leaves a dead client behind; drop it so the
    // next press, or the retry below, starts fresh instead of waiting on it forever.
    // Logged out: the page is showing a QR. Keep it open so you can scan it (watchForQr).
    if (linking && client) { console.log('[whatsapp] not linked: scan the QR at /whatsapp'); return; }
    console.error('[whatsapp]', e);
    const c = client; client = null;
    try { await c?.destroy(); } catch {}
    state = 'error'; detail = e.message;
    settle(e);
    if (alwaysOn() || (autoReply && autoReplyMode() !== 'off')) {
      console.log('[whatsapp] start failed; retrying in 60s');
      setTimeout(() => { if (!client) start(); }, 60_000);
    }
  });
}

// whatsapp-web.js can hang on WhatsApp's newer login page instead of emitting 'qr'.
// So we look at the page ourselves: if it shows a QR, save a picture of it for /whatsapp;
// once it's scanned, start over so the library loads the now-linked session.
let linking = false;
function watchForQr(c) {
  linking = false;
  const t = setInterval(async () => {
    if (client !== c) return clearInterval(t);
    if (state === 'ready' || state === 'syncing') return clearInterval(t);
    try {
      const qr = await c.pupPage?.$('div[data-ref] canvas, canvas[aria-label*="QR" i], canvas[aria-label*="scan" i]');
      if (qr) {
        await qr.screenshot({ path: QR_FILE });
        if (!linking) {
          linking = true; sawQr = true; state = 'qr';
          detail = 'not linked: scan the QR (menu bar → WhatsApp)';
          console.log(`[whatsapp] QR ready: ${QR_FILE}`);
          settle(new Error('WhatsApp not linked: scan the QR from the menu bar'));
          if (!qrOpened) { qrOpened = true; execFile('open', [`http://127.0.0.1:${process.env.PORT || 7777}/whatsapp`]); }
        }
      } else if (linking && (await c.pupPage?.$('#pane-side, [data-icon="chat"], progress'))) {
        // Scanned: restart with the linked session.
        clearInterval(t);
        console.log('[whatsapp] QR scanned; starting again with the new link');
        linking = false; state = 'starting'; detail = 'linked, loading';
        fs.rmSync(QR_FILE, { force: true });
        client = null;
        try { await c.destroy(); } catch {}
        start();
      }
    } catch {}
  }, 2500);
}

export async function ensureReady() {
  clearTimeout(idleTimer);
  if (state === 'ready' && client) return;
  if (state === 'error' && client) { const c = client; client = null; try { await c.destroy(); } catch {} }
  if (!client) start();
  if (state === 'qr') throw new Error('WhatsApp not linked: scan the QR from the menu bar');
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`WhatsApp didn't load within ${READY_TIMEOUT_MS / 1000}s`)), READY_TIMEOUT_MS);
    readyWaiters.push({ resolve: () => { clearTimeout(t); resolve(); }, reject: (e) => { clearTimeout(t); reject(e); } });
  });
}

function scheduleIdleStop() {
  if (alwaysOn() || autoReply) return; // must stay up to see incoming messages while away
  clearTimeout(idleTimer);
  idleTimer = setTimeout(async () => {
    if (state !== 'ready') return; // keep Chrome up while linking
    console.log('[whatsapp] idle, closing Chrome');
    await stop();
  }, IDLE_MS);
}

// WhatsApp replaced the old About with "text status" (text + emoji + optional expiry).
// whatsapp-web.js 1.34.8 still calls the removed WAWebContactStatusBridge.setMyStatus,
// so call WhatsApp's own action (the one its About editor uses) directly.
// It resolves after the server confirms, and updates the local "me" contact on success.
export async function setAbout(text, emoji = null, minutes = 0) {
  await ensureReady();
  const toastText = await client.pupPage.evaluate(async (text, emoji, secs) => {
    const r = await window.require('WAWebTextStatusAction').setMyTextStatus({
      text: text || null,
      emoji: emoji || null,
      duration: secs, // -1 = no expiry
    });
    return String(r?.text ?? r?.actionText ?? '');
  }, text, emoji, minutes > 0 ? minutes * 60 : -1);
  scheduleIdleStop();
  if (/couldn.t/i.test(toastText)) throw new Error(`WhatsApp: ${toastText}`);
}

export async function readAbout() {
  await ensureReady();
  scheduleIdleStop();
  return client.pupPage.evaluate(() => {
    const me = window.require('WAWebContactCollection').ContactCollection.getMeContact();
    return {
      about: me?.textStatusString ?? null,
      emoji: me?.textStatusEmoji ?? null,
      expiresInSec: me?.textStatusEphemeralDuration ?? null,
      updated: me?.textStatusLastUpdateTime ? new Date(me.textStatusLastUpdateTime * 1000).toISOString() : null,
    };
  });
}

// ---- inbox: every message that arrives while you're away, kept on this Mac only ----
export const INBOX_FILE = hubPath('inbox.jsonl');
const MEDIA_LABEL = { image: '📷 Photo', video: '🎥 Video', ptt: '🎤 Voice message', audio: '🎵 Audio', document: '📄 Document',
  sticker: '🌟 Sticker', location: '📍 Location', vcard: '👤 Contact card', multi_vcard: '👥 Contacts', call_log: '📞 Call', poll_creation: '📊 Poll' };
// Kept in memory (reads are free) and appended to the file; old messages are cleared by
// cleanupInbox(), which the hub runs at start and once a day.
//   INBOX_KEEP_DAYS      default 30, 0 = keep forever
//   INBOX_MAX_MESSAGES   default 5000, newest kept (protects against a flooding group)
const keepDays = () => settings.get('inboxKeepDays');
const maxMessages = () => settings.get('inboxMaxMessages');
const MAX_TEXT = 4000;
let inbox = null; // loaded lazily
function loadInbox() {
  if (inbox) return inbox;
  let lines = [];
  try { lines = fs.readFileSync(INBOX_FILE, 'utf8').split('\n').filter(Boolean); } catch {}
  inbox = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); // skip a corrupt line
  return inbox;
}
function inboxAdd(entry) {
  if (entry.text && entry.text.length > MAX_TEXT) entry.text = entry.text.slice(0, MAX_TEXT) + ' …';
  loadInbox().push(entry);
  try { fs.appendFileSync(INBOX_FILE, JSON.stringify(entry) + '\n'); } catch (e) { console.error('[inbox]', e.message); }
}
export function readInbox() { return loadInbox(); }
export function inboxSettings() { return { keepDays: keepDays(), maxMessages: maxMessages() }; }
// Drop messages older than INBOX_KEEP_DAYS and beyond INBOX_MAX_MESSAGES; rewrite the file atomically.
export function cleanupInbox() {
  const all = loadInbox();
  const days = keepDays();
  let kept = days > 0 ? all.filter((e) => Date.parse(e.at) >= Date.now() - days * 86_400_000) : all;
  if (kept.length > maxMessages()) kept = kept.slice(-maxMessages());
  if (kept.length === all.length) return 0;
  const tmp = INBOX_FILE + '.tmp';
  fs.writeFileSync(tmp, kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : ''));
  fs.renameSync(tmp, INBOX_FILE);
  inbox = kept;
  return all.length - kept.length;
}
// Forget greetings from earlier days (the file only needs today's).
export function cleanupGreeted() {
  try {
    const g = JSON.parse(fs.readFileSync(GREETED_FILE, 'utf8'));
    for (const k of Object.keys(g)) if (g[k] !== today()) delete g[k];
    fs.writeFileSync(GREETED_FILE, JSON.stringify(g));
  } catch {}
}

function note(entry) {
  autoReplyLog.unshift({ at: new Date().toISOString(), ...entry });
  autoReplyLog.length = Math.min(autoReplyLog.length, 20);
  const t = new Date().toLocaleTimeString(process.env.LOCALE || undefined, { hour: 'numeric', minute: '2-digit' });
  console.log(`[${t}] [whatsapp] auto-reply ${entry.action}: ${entry.chat}${entry.reason ? ` (${entry.reason})` : ''}`);
}

// WhatsApp can deliver the same message twice (e.g. under your number and a privacy id).
const seenIds = new Set();
// Messages that reach us this late (laptop was asleep/offline) are logged but not auto-replied:
// "in a meeting until 4 PM" sent at 7 PM would be wrong.
// When you last sent a message yourself. Auto-replies pause for a while after that.
let lastMine = 0;
const youreActive = () => Date.now() - lastMine < settings.get('activePauseMinutes') * 60_000;
const lateMs = () => settings.get('lateMinutes') * 60_000;

// Daily cap on auto-replies (Settings tab, default 30): a safety net so it never behaves like a bulk sender.
const COUNT_FILE = hubPath('autoreply-count.json');
export function repliesToday() {
  try { const c = JSON.parse(fs.readFileSync(COUNT_FILE, 'utf8')); return c.date === today() ? c.n : 0; } catch { return 0; }
}
function countReply() {
  try { fs.writeFileSync(COUNT_FILE, JSON.stringify({ date: today(), n: repliesToday() + 1 })); } catch {}
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function onIncoming(msg, { selfTest = false } = {}) {
  if (!autoReply || autoReplyMode() === 'off') return;
  const mid = msg.id?._serialized;
  if (mid) {
    if (seenIds.has(mid)) return;
    seenIds.add(mid);
    if (seenIds.size > 2000) seenIds.delete(seenIds.values().next().value);
  }
  const chatId = msg.fromMe && selfTest ? msg.to : msg.from;
  if (selfTest && recentlySent.has(msg.body)) return; // our own reply in the self chat
  if (!selfTest) {
    if (msg.fromMe) return;
    if (msg.isStatus || chatId === 'status@broadcast') return;
    if (/@(broadcast|newsletter)$/.test(chatId)) return; // broadcast lists, channels
    if (msg.timestamp * 1000 < autoReply.since) return; // only messages after you went away
  }
  let name = chatId, why = 'self-test', sender = null;
  const isGroup = chatId.endsWith('@g.us');
  const record = (entry) => {
    note(entry);
    inboxAdd({
      at: new Date((msg.timestamp || Date.now() / 1000) * 1000).toISOString(),
      session: autoReply.since, preset: autoReply.preset,
      chat: entry.chat, group: isGroup, sender, self: selfTest,
      text: msg.body || '', kind: msg.type === 'chat' ? null : (MEDIA_LABEL[msg.type] || msg.type),
      action: entry.action, reason: entry.reason || null,
    });
    return null;
  };
  try {
    if (isGroup) {
      const chat = await msg.getChat();
      name = chat.name || chatId;
      if (!selfTest) {
        why = groupMatch(chat.name);
        if (!why) return; // most groups: stay silent, don't even log
      }
      try { const a = await msg.getContact(); sender = a.name || a.pushname || a.number || null; } catch {}
    } else {
      const c = await msg.getContact();
      name = c.name || c.pushname || c.number || chatId;
    }
    if (!selfTest && !chatId.endsWith('@g.us')) {
      const contact = await msg.getContact();
      why = audienceMatch(contact);
      if (!why) return record({ action: 'ignore', chat: name, reason: 'not in auto-reply list' });
      if (why === 'unknown number') {
        if (Date.now() < unknownOkAfter) return record({ action: 'ignore', chat: name, reason: 'contacts still syncing after relink' });
        // A privacy id (@lid) we can't map to a phone number isn't proof of a stranger.
        if (chatId.endsWith('@lid') && !contact.number) return record({ action: 'ignore', chat: name, reason: 'sender not resolved yet' });
      }
    }
  } catch (e) { if (!selfTest) return record({ action: 'ignore', chat: name, reason: `contact lookup failed: ${e.message}` }); }
  // Your self chat shows up under both your number and a privacy id; count it once.
  const key = selfTest ? 'self' : chatId;
  forgetOld();
  const last = replied.get(key);
  // One reply per person per status per day: write again only when your status has changed.
  if (last && last.preset === autoReply.preset) {
    return record({ action: 'skip', chat: name, reason: 'already told them today, status unchanged' });
  }
  if (last && Date.now() - last.at < repeatAfterMs()) {
    return record({ action: 'skip', chat: name, reason: `replied ${Math.round((Date.now() - last.at) / 60_000)} min ago` });
  }
  const lateBy = Date.now() - msg.timestamp * 1000;
  if (!selfTest && lateBy > lateMs()) {
    return record({ action: 'logged', chat: name, reason: `arrived ${Math.round(lateBy / 60_000)} min late, no auto-reply` });
  }
  if (autoReply.expiresAt && Date.now() >= autoReply.expiresAt) {
    return record({ action: 'logged', chat: name, reason: 'the reply names a time that has passed, not sent' });
  }
  if (!selfTest && youreActive()) {
    return record({ action: 'logged', chat: name, reason: "you're using WhatsApp, no auto-reply" });
  }
  if (!selfTest && repliesToday() >= settings.get('dailyLimit')) {
    return record({ action: 'logged', chat: name, reason: `daily limit reached (${settings.get('dailyLimit')} replies)` });
  }
  // Today's first reply → the full message. Later ones (after the repeat window) are short:
  // same status → follow-up ("Still in the meeting…"), new status → "Update: she's now …".
  const changed = last && last.preset !== autoReply.preset;
  let text = !last ? autoReply.text : changed ? (autoReply.changed || autoReply.text) : (autoReply.followUp || autoReply.text);
  const greet = rules().greeting;
  if (greet && !greetedToday(key)) text = `${greet}\n${text}`;
  replied.set(key, { at: Date.now(), preset: autoReply.preset });
  saveReplied();
  // While self-testing, real contacts are never messaged: they're treated as dry-run.
  const mode = process.env.WHATSAPP_AUTOREPLY_SELFTEST === '1' && !selfTest ? 'dryrun' : autoReplyMode();
  if (mode === 'dryrun') return record({ action: 'would-reply', chat: name, reason: why, text });
  recentlySent.add(text); setTimeout(() => recentlySent.delete(text), 120_000);
  // Behave like a person: show "typing…" for a random few seconds before replying.
  const lo = settings.get('replyDelayMin'), hi = Math.max(lo, settings.get('replyDelayMax'));
  const wait = (lo + Math.random() * (hi - lo)) * 1000;
  let chat = null;
  try { chat = await msg.getChat(); await chat.sendStateTyping(); } catch {}
  await sleep(wait);
  if (!selfTest && youreActive()) { // you replied while we were "typing"
    try { await chat?.clearState(); } catch {}
    replied.delete(key); saveReplied();
    return record({ action: 'logged', chat: name, reason: "you're using WhatsApp, no auto-reply" });
  }
  await client.sendMessage(chatId, text);
  try { await chat?.clearState(); } catch {}
  if (!selfTest) countReply();
  if (greet) markGreeted(key);
  record({ action: !last ? 'replied' : changed ? 'replied (status changed)' : 'replied (follow-up)', chat: name, reason: why, text });
}

// Called on every preset change. cfg = { text, preset } to enable, null to disable.
// After the auto-reply switch changes: start Chrome if replies are now needed, or let it idle.
// Values from autoreply.json that the Settings tab can override.
export function settingsFallbacks() {
  const r = rules();
  return { repeatAfterMinutes: r.repeatAfterMinutes, unknownNumbers: r.unknownNumbers };
}

export async function autoReplySwitched() {
  if (autoReply && autoReplyMode() !== 'off') { clearTimeout(idleTimer); await ensureReady(); }
  else scheduleIdleStop();
}

export async function setAutoReply(cfg) {
  forgetOld(); saveReplied();
  autoReply = cfg ? { ...cfg, since: Date.now() } : null;
  if (autoReply && autoReplyMode() !== 'off') { clearTimeout(idleTimer); await ensureReady(); }
  else scheduleIdleStop();
}

export async function sendToSelf(text) {
  await ensureReady();
  await client.sendMessage(client.info.wid._serialized, text);
  scheduleIdleStop();
}


export async function stop() {
  clearTimeout(idleTimer);
  const c = client; client = null;
  if (c) { try { await c.destroy(); } catch {} }
  state = 'off'; detail = '';
}

export async function debugShot(file) {
  if (!client?.pupPage) throw new Error('no page');
  await client.pupPage.screenshot({ path: file });
  const info = await client.pupPage.evaluate(() => ({
    title: document.title,
    hasWWebJS: !!window.WWebJS,
    debugVersion: window.Debug?.VERSION,
  }));
  let st = null; try { st = await client.getState(); } catch (e) { st = 'err: ' + e.message; }
  return { ...info, waState: st, ours: state };
}

