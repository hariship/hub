// "Sign in with Google" (OAuth, read-only Gmail) and bank alert emails → transactions.
// Needs your own Google OAuth client (a "Web application" client, see README): either the JSON file Google gives you
// saved as ~/.hub/finance/google-client.json, or GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in .env.
// The refresh token is kept in ~/.hub/finance/google.json (readable only by you).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { FINANCE_DIR } from './categorize.js';

const TOKEN_FILE = path.join(FINANCE_DIR, 'google.json');
const CLIENT_FILE = path.join(FINANCE_DIR, 'google-client.json');
const SCOPES = 'https://www.googleapis.com/auth/gmail.readonly openid email';
// Who sends transaction alerts. Override with FINANCE_ALERT_SENDERS (comma-separated).
const DEFAULT_SENDERS = [
  'alerts@hdfcbank.net', 'alerts@hdfcbank.bank.in', 'alerts@axisbank.com', 'alerts@axis.bank.in',
  'credit_cards@icicibank.com', 'alerts@icicibank.com', 'alerts@kotak.com', 'alerts@sbi.co.in', 'donotreply.sbiatm@alerts.sbi.co.in',
];
export const senders = () => (process.env.FINANCE_ALERT_SENDERS || '').split(',').map((s) => s.trim()).filter(Boolean).concat(process.env.FINANCE_ALERT_SENDERS ? [] : DEFAULT_SENDERS);

function client() {
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) return { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };
  try { const j = JSON.parse(fs.readFileSync(CLIENT_FILE, 'utf8')); const c = j.web || j.installed; return { id: c.client_id, secret: c.client_secret }; }
  catch { return null; }
}
export const configured = () => !!client();
// Google sends you back to the same address you started from: localhost on the Mac, or your Tailscale
// address on the phone. Both must be listed as redirect URIs on the OAuth client.
export function redirectFor(host) {
  const h = String(host || '');
  if (/\.ts\.net$/i.test(h)) return `https://${h}/finance/google/callback`;
  return `http://localhost:${process.env.PORT || 7777}/finance/google/callback`;
}
function readToken() { try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return null; } }
function writeToken(t) { fs.mkdirSync(FINANCE_DIR, { recursive: true }); fs.writeFileSync(TOKEN_FILE, JSON.stringify(t), { mode: 0o600 }); }

export function status() {
  const t = readToken();
  // Google ends sign-ins of apps in "Testing" mode after 7 days: then sign in again.
  const expired = /sign-in expired|invalid_grant/i.test(t?.lastError || '');
  return { configured: configured(), connected: !!t?.refresh_token && !expired, expired, email: t?.email || null,
    lastSync: t?.lastSync || null, lastError: t?.lastError || null, connectedAt: t?.connectedAt || null };
}

const pending = new Map(); // state → expiry (protects the callback from forged requests)
export function authUrl(host) {
  const c = client();
  if (!c) throw new Error('Google client not set up (see README)');
  const state = crypto.randomBytes(16).toString('hex');
  const redirect = redirectFor(host);
  pending.set(state, { exp: Date.now() + 10 * 60_000, redirect });
  const q = new URLSearchParams({ client_id: c.id, redirect_uri: redirect, response_type: 'code',
    scope: SCOPES, access_type: 'offline', prompt: 'consent', state });
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
}

export async function handleCallback(params) {
  const state = params.get('state');
  const p = state && pending.get(state);
  if (!p || p.exp < Date.now()) throw new Error('Sign-in link expired, try again');
  pending.delete(state);
  const c = client();
  if (params.get('error')) throw new Error(`Google said: ${params.get('error')}`);
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({
    code: params.get('code'), client_id: c.id, client_secret: c.secret,
    redirect_uri: p.redirect, grant_type: 'authorization_code' }) });
  const j = await r.json();
  if (!r.ok || !j.refresh_token) throw new Error(j.error_description || j.error || 'No refresh token from Google');
  const email = JSON.parse(Buffer.from(j.id_token.split('.')[1], 'base64url').toString()).email;
  writeToken({ refresh_token: j.refresh_token, email, connectedAt: new Date().toISOString() });
  access = { token: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return email;
}

export function disconnect() {
  const t = readToken();
  if (t?.refresh_token) fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', body: new URLSearchParams({ token: t.refresh_token }) }).catch(() => {});
  fs.rmSync(TOKEN_FILE, { force: true }); access = null;
}

let access = null;
async function token() {
  if (access && access.exp > Date.now()) return access.token;
  const t = readToken();
  if (!t?.refresh_token) throw new Error('Gmail not connected');
  const c = client();
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({
    refresh_token: t.refresh_token, client_id: c.id, client_secret: c.secret, grant_type: 'refresh_token' }) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error === 'invalid_grant' ? 'Google sign-in expired: sign in again in Settings' : (j.error_description || j.error));
  access = { token: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 };
  return access.token;
}
// Gentle with Google's per-minute quota: at most ~5 requests a second, and wait + retry when told to slow down.
let lastCall = 0;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function gmail(p, attempt = 0) {
  const wait = lastCall + 200 - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${p}`, { headers: { Authorization: `Bearer ${await token()}` } });
  if (r.ok) return r.json();
  const body = await r.text();
  if ((r.status === 429 || (r.status === 403 && /quota|rateLimit/i.test(body))) && attempt < 4) {
    const secs = Number(r.headers.get('retry-after')) || 20 * (attempt + 1);
    console.log(`[finance] gmail asked us to slow down; waiting ${secs}s`);
    await sleep(secs * 1000);
    return gmail(p, attempt + 1);
  }
  const msg = body.match(/"message":\s*"([^"]+)"/)?.[1] || body.slice(0, 200);
  throw new Error(`Gmail ${r.status}: ${msg}`);
}

// Only alert emails from the bank senders, since `afterDate` (YYYY-MM-DD).
export async function listAlertIds(afterDate) {
  const q = `from:(${senders().join(' OR ')}) after:${afterDate.replaceAll('-', '/')}`;
  const ids = []; let pageToken = '';
  do {
    const j = await gmail(`messages?${new URLSearchParams({ q, maxResults: '500', ...(pageToken && { pageToken }) })}`);
    ids.push(...(j.messages || []).map((m) => m.id));
    pageToken = j.nextPageToken || '';
  } while (pageToken && ids.length < 5000);
  return ids;
}

const decode = (b) => Buffer.from(b || '', 'base64url').toString('utf8');
function bodyText(part) {
  if (!part) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) return decode(part.body.data);
  if (part.parts) { const plain = part.parts.map(bodyText).find((t) => t); if (plain) return plain; }
  if (part.mimeType === 'text/html' && part.body?.data) return decode(part.body.data).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  return '';
}
export async function getAlert(id) {
  const m = await gmail(`messages/${id}?format=full`);
  const h = Object.fromEntries((m.payload?.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
  return { id, from: h.from || '', subject: h.subject || '', at: new Date(Number(m.internalDate)).toISOString(),
    text: (bodyText(m.payload) || m.snippet || '').replace(/\s+/g, ' ').trim() };
}

// Alert email → { date, debit, credit, last4, desc } or null if it isn't a transaction.
export function parseAlert({ text, subject, at, from }) {
  const s = `${subject} ${text}`;
  const amt = s.match(/(?:Rs\.?|INR|₹)\s*([\d,]+(?:\.\d{1,2})?)/i);
  if (!amt) return null;
  const amount = Number(amt[1].replace(/,/g, ''));
  if (!amount) return null;
  const out = /\b(debited|spent|withdrawn|paid|sent|deducted|charged)\b/i.test(s) || /auto ?pay\b.{0,100}?\bprocessed\b/i.test(s);
  const inn = /\b(credited|received|deposited|refunded|reversed)\b/i.test(s);
  if (!out && !inn) return null;
  // Not transactions: OTPs, reminders, upcoming debits, statements. Footers often mention "OTP", so look
  // at the subject and the opening of the email, not the whole thing.
  const head = `${subject} ${text.slice(0, 300)}`;
  if (/\bOTP\b|one time password/i.test(subject) || /\b\d{4,8} is (?:the|your) (?:OTP|one time password)/i.test(text)) return null;
  if (/will be debited|upcoming|due date|minimum amount due|statement is (?:ready|generated)|e-?mandate (?:registered|created)|could not be|unsuccessful|declined|balance .{0,30}dropped/i.test(head)) return null;
  const debit = out && !(inn && s.search(/credited|received|refunded|reversed/i) < s.search(/debited|spent|withdrawn|paid|sent|deducted|charged/i));
  // Your account: "from account 1234", "from your account ending XX1234", "card ending 1234", "A/c no. XX1234".
  const last4 = s.match(/\bfrom\s+(?:your\s+)?(?:a\/?c|account|card)\s*(?:no\.?\s*)?(?:ending\s*(?:with|in)?\s*)?[X*]*(\d{4})\b/i)?.[1]
    || s.match(/(?:a\/?c|account|card)[^\d]{0,30}?(?:\*+|x+|ending\s*(?:with|in)?\s*(?:\*+|x+)?)(\d{4})\b/i)?.[1] || '';
  // The other side: "to account *5678" (UPI to an account number, no name)
  const toAcct = s.match(/\bto\s+(?:a\/?c|account)\s*[X*]*(\d{4})\b/i)?.[1] || '';
  const dm = s.match(/\b(?:on|Date:)\s*(\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}[- ][A-Za-z]{3}[- ]\d{2,4})/i)?.[1];
  // Who: "to VPA xyz@bank NAME", "at MERCHANT", "towards MERCHANT", "Info: …", "by VPA …"
  // Axis-style "Transaction Info: UPI/P2M/…/NAME" or "… by NEFT/…/NAME": same shape as statement narrations.
  // Some alerts quote the statement narration itself: use it as-is so the statement rules apply.
  const info = s.match(/Reference Details:?\s*(.+?)\s+Available Balance/i)?.[1]
    || s.match(/added to\s+((?:IB FUNDS TRANSFER|NEFT|IMPS|RTGS)\S*.+?)\s+account on/i)?.[1]
    || s.match(/Transaction Info:?\s*(.+?)(?:\s+If this|\s+Please|\.\s|$)/i)?.[1] || s.match(/\bby\s+((?:NEFT|IMPS|RTGS|RD|UPI|ACH)\/\S+)/i)?.[1];
  // "Your Youtube bill, set up through E-mandate (Auto payment), has been successfully paid using your … Card":
  // a confirmation of a card charge that usually has its own alert too (see `confirm`).
  const mandate = s.match(/Your\s+(.+?)\s+bill,?\s+set up through E-?mandate/i)?.[1];
  const auto = mandate || s.match(/auto ?pay of [^ ]+ [\d,.]+ for (.+?) (?:has been )?processed/i)?.[1];
  // HDFC: "towards VPA ****1234@ybl (Payee Name)"; e-mandates: "towards PAYEE CORP/123 with UMRN …"
  // Internal transfers name the other account: "added to NAME-XXXXXX5678-… account", "… Date: …  X: NAME-XXXX5678-…: INR".
  const other = s.match(/added to\s+(.+?)-[X*\d]*?(\d{4})\b[^ ]*\s+account/i) || s.match(/Date:\s*\S+\s+[A-Za-z ]{2,30}:\s*(.+?)-[X*\d]*?(\d{4})\b[^:]*:\s*(?:INR|Rs)/i);
  const otherLast4 = other?.[2] || '';  // (also read from the quoted narration below)
  const named = other?.[1] || s.match(/\bSender:\s*([^(]+?)\s*\(VPA/i)?.[1]
    || s.match(/\bVPA\s+\S+\s+\(([^)]{2,60})\)/i)?.[1] || s.match(/\btowards\s+(?!VPA\b)(.+?)\s+(?:with UMRN|on \d)/i)?.[1];
  const vpa = s.match(/\bVPA\s+(\S+@[a-z]+)/i)?.[1] || '';
  const who = named ? `${named}${vpa ? ' ' + vpa : ''}` : auto || s.match(/\bto\s+VPA\s+\S+\s+(.+?)\s+on\s+\d/i)?.[1] || s.match(/\bVPA\s+(\S+@\S+)/i)?.[1]
    || s.match(/\b(?:at|towards|to)\s+([A-Z0-9][A-Za-z0-9 &.*'_-]{2,40}?)\s+(?:on|at|via|using|from|\.)\s/i)?.[1]
    || s.match(/\bInfo:?\s*([^.]{3,60})/i)?.[1] || '';
  const kind = /\bUPI\b/i.test(s) ? 'UPI' : /debit card|credit card|\bcard\b/i.test(s) ? 'CARD' : /NEFT|IMPS|RTGS/i.test(s) ? 'BANK' : 'TXN';
  const bank = (from.match(/@([a-z]+)/i)?.[1] || 'bank').replace(/bank$/i, '').toUpperCase();
  const desc = info ? info : `${auto ? 'CARD' : kind} ${who.trim() || subject}`;
  const otherFromInfo = info?.match(/^(?:IB FUNDS TRANSFER (?:CR|DR)|NEFT|IMPS)-[X*]*\d*?(\d{4})-/i)?.[1] || '';
  return { date: dm || at.slice(0, 10), debit: debit ? amount : 0, credit: debit ? 0 : amount, last4, bank, otherLast4: otherFromInfo || otherLast4 || toAcct,
    confirm: !!mandate,
    ...(toAcct && !named ? { desc: `BANK Account ••${toAcct}` } : {}),
    desc: desc.replace(/\s+/g, ' ').slice(0, 160) };
}

export function markSynced(err) {
  const t = readToken(); if (!t) return;
  t.lastSync = new Date().toISOString(); t.lastError = err || null; writeToken(t);
}
