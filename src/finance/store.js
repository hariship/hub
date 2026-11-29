// Transactions in ~/.hub/finance/finance.db (Node's built-in SQLite). Nothing leaves the Mac.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseStatement, parseDate } from './parse.js';
import { classify, saveRule, FINANCE_DIR, CATEGORIES, SPECIAL } from './categorize.js';
import * as gmail from './gmail.js';
import * as settings from '../settings.js';

export const STATEMENTS_DIR = path.join(FINANCE_DIR, 'statements');
const DB_FILE = path.join(FINANCE_DIR, 'finance.db');
// Accounts to leave out entirely, e.g. a joint account where you're the secondary holder (FINANCE_IGNORE_ACCOUNTS=1234,5678).
const ignored = () => (process.env.FINANCE_IGNORE_ACCOUNTS || '').split(',').map((s) => s.trim().slice(-4)).filter(Boolean);
// Where your income arrives (last 4 digits). If set, money into other accounts isn't counted as income
// (FINANCE_INCOME_ACCOUNTS=1234); it shows as "Money in" unless you mark it Income.
const incomeAccounts = () => (process.env.FINANCE_INCOME_ACCOUNTS || '').split(',').map((s) => s.trim().slice(-4)).filter(Boolean);
function incomeKind(kind, category, last4) {
  if (kind !== 'income' || !incomeAccounts().length || incomeAccounts().includes(last4)) return [kind, category];
  return ['moneyin', 'Money in'];
}
const selfNames = () => (process.env.FINANCE_SELF_NAMES || '').split(',').map((s) => s.trim()).filter(Boolean);

let db = null;
function open() {
  if (db) return db;
  fs.mkdirSync(STATEMENTS_DIR, { recursive: true });
  fs.chmodSync(FINANCE_DIR, 0o700);
  db = new DatabaseSync(DB_FILE);
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, bank TEXT, last4 TEXT, type TEXT, label TEXT);
    CREATE TABLE IF NOT EXISTS txns (
      id TEXT PRIMARY KEY, account TEXT, date TEXT, desc TEXT, ref TEXT,
      amount REAL,            -- negative = money out
      balance REAL, merchant TEXT, kind TEXT, category TEXT,
      manual INTEGER DEFAULT 0, -- category set by you; never overwritten by rules
      source TEXT, added TEXT);
    CREATE INDEX IF NOT EXISTS txns_date ON txns(date);
    CREATE TABLE IF NOT EXISTS imports (file TEXT PRIMARY KEY, mtime REAL, count INTEGER, at TEXT);
    CREATE TABLE IF NOT EXISTS emails (id TEXT PRIMARY KEY, at TEXT, txn TEXT);`);
  // Keep each alert's text locally so re-reading never needs Gmail again.
  for (const c of ['sender TEXT', 'subject TEXT', 'body TEXT']) { try { db.exec(`ALTER TABLE emails ADD COLUMN ${c}`); } catch {} }
  return db;
}

// Same transaction in an overlapping statement → same id → not added twice.
const txnId = (acc, t) => crypto.createHash('sha1').update([acc, t.date, t.debit, t.credit, t.ref, t.desc, t.balance].join('|')).digest('hex').slice(0, 20);

// Keep this many months, counting the current one (Settings → Money, default 1 = this month from the 1st).
export function keepFrom(now = new Date()) {
  const months = Math.max(1, settings.get('financeMonths'));
  const d = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);
  return d.toLocaleDateString('en-CA');
}

export function importFile(file) {
  const d = open();
  const parsed = parseStatement(file);
  const { account } = parsed;
  if (account.last4 && ignored().includes(account.last4)) return { account: `ignored ••${account.last4}`, read: parsed.txns.length, added: 0 };
  const txns = parsed.txns.filter((t) => t.date >= keepFrom());
  const accId = `${account.bank}-${account.type}-${account.last4 || 'x'}`.toLowerCase();
  d.prepare('INSERT OR IGNORE INTO accounts (id, bank, last4, type, label) VALUES (?, ?, ?, ?, ?)')
    .run(accId, account.bank, account.last4, account.type, `${account.bank} ${account.type[0]?.toUpperCase()}${account.type.slice(1)}${account.last4 ? ' ••' + account.last4 : ''}`);
  const ins = d.prepare(`INSERT OR IGNORE INTO txns (id, account, date, desc, ref, amount, balance, merchant, kind, category, source, added)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let added = 0;
  d.exec('BEGIN');
  for (const t of txns) {
    const c = classify(t, { selfNames: selfNames() });
    const [kind, category] = incomeKind(c.kind, c.category, account.last4);
    added += ins.run(txnId(accId, t), accId, t.date, t.desc, t.ref, t.credit ? t.credit : -t.debit, t.balance,
      c.merchant, kind, category, path.basename(file), new Date().toISOString()).changes;
  }
  d.exec('COMMIT');
  matchTransfers();
  d.prepare('INSERT OR REPLACE INTO imports (file, mtime, count, at) VALUES (?, ?, ?, ?)')
    .run(path.basename(file), fs.statSync(file).mtimeMs, txns.length, new Date().toISOString());
  return { account: accId, read: txns.length, added };
}

// Money out of one of your accounts and the same amount into another within 3 days = a transfer, not spending.
export function matchTransfers() {
  const d = open();
  // Any money out (not set by hand) whose exact amount lands in another of your accounts within a day.
  const outs = d.prepare(`SELECT id, account, date, amount FROM txns WHERE amount < 0 AND kind IN ('spend','fee') AND manual = 0`).all();
  const findIn = d.prepare(`SELECT id FROM txns WHERE amount = ? AND account != ? AND kind IN ('income','transfer') AND manual = 0
    AND julianday(date) BETWEEN julianday(?) - 1 AND julianday(?) + 2 LIMIT 1`);
  const mark = d.prepare(`UPDATE txns SET kind = 'transfer', category = 'Transfer' WHERE id = ? AND manual = 0`);
  let n = 0;
  for (const o of outs) {
    const hit = findIn.get(-o.amount, o.account, o.date, o.date);
    if (hit) { mark.run(o.id); mark.run(hit.id); n++; }
  }
  return n;
}

// Import new or changed files in ~/.hub/finance/statements.
export function importFolder() {
  const d = open();
  const seen = new Map(d.prepare('SELECT file, mtime FROM imports').all().map((r) => [r.file, r.mtime]));
  const out = [];
  for (const f of fs.readdirSync(STATEMENTS_DIR)) {
    if (!/\.(xls|xlsx|csv)$/i.test(f)) continue;
    const full = path.join(STATEMENTS_DIR, f);
    if (seen.get(f) === fs.statSync(full).mtimeMs) continue;
    try { out.push({ file: f, ...importFile(full) }); } catch (e) { out.push({ file: f, error: e.message }); }
  }
  return out;
}

// ---- Gmail alerts ------------------------------------------------------------
let syncing = null;
export function syncEmail() {
  if (syncing) return syncing;
  syncing = (async () => {
    const d = open();
    const done = new Set(d.prepare('SELECT id FROM emails').all().map((r) => r.id));
    let added = 0, seen = 0;
    try {
      const ids = (await gmail.listAlertIds(keepFrom())).filter((id) => !done.has(id));
      const markEmail = d.prepare('INSERT OR REPLACE INTO emails (id, at, txn, sender, subject, body) VALUES (?, ?, ?, ?, ?, ?)');
      for (const id of ids) {
        const mail = await gmail.getAlert(id); seen++;
        const r = emailToTxn(mail);
        added += r.added;
        markEmail.run(id, mail.at, r.txnId, mail.from, mail.subject, mail.text);
      }
      matchTransfers();
      gmail.markSynced();
      if (seen) console.log(`[finance] gmail: ${seen} alert email(s), ${added} transaction(s) added`);
      return { seen, added };
    } catch (e) { gmail.markSynced(e.message); throw e; }
    finally { syncing = null; }
  })();
  return syncing;
}

// One alert email → one transaction (or none). Used for new emails and when re-reading stored ones.
function emailToTxn(mail) {
  const d = open();
  const t = gmail.parseAlert(mail);
  if (!t || (t.last4 && ignored().includes(t.last4))) return { txnId: null, added: 0 };
  t.date = parseDate(t.date) || mail.at.slice(0, 10);
  if (t.date < keepFrom()) return { txnId: null, added: 0 };
  const acc = accountFor(t.bank, t.last4);
  const c = classify(t, { selfNames: selfNames() });
  // Money to/from another of your own accounts is a transfer, not spending or income.
  const own = t.otherLast4 && d.prepare('SELECT 1 FROM accounts WHERE last4 = ? AND id != ?').get(t.otherLast4, acc);
  const [k2, c2] = incomeKind(c.kind, c.category, t.last4);
  const kind = own ? 'transfer' : k2, category = own ? 'Transfer' : c2;
  const txnId = crypto.createHash('sha1').update('gmail:' + mail.id).digest('hex').slice(0, 20);
  // Banks sometimes send a card alert *and* an "e-mandate bill paid" confirmation for the same charge:
  // keep one. Confirmations are skipped if the charge is already there, and replaced if it arrives later.
  const amount = t.credit ? t.credit : -t.debit;
  const twin = d.prepare(`SELECT id, ref FROM txns WHERE account = ? AND amount = ? AND source = 'gmail' AND id != ?
    AND abs(julianday(date) - julianday(?)) <= 1`);
  if (t.confirm) { if (twin.get(acc, amount, txnId, t.date)) return { txnId: null, added: 0 }; }
  else {
    const mandateIds = new Set(d.prepare(`SELECT txn FROM emails WHERE body LIKE '%set up through E%mandate%' AND txn IS NOT NULL`).all().map((r) => r.txn));
    for (const r of d.prepare(`SELECT id FROM txns WHERE account = ? AND amount = ? AND source = 'gmail' AND abs(julianday(date) - julianday(?)) <= 1`).all(acc, amount, t.date))
      if (mandateIds.has(r.id)) d.prepare('DELETE FROM txns WHERE id = ?').run(r.id);
  }
  const added = d.prepare(`INSERT OR IGNORE INTO txns (id, account, date, desc, ref, amount, balance, merchant, kind, category, source, added)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'gmail', ?)`).run(txnId, acc, t.date, t.desc, mail.id, amount,
    c.merchant, kind, category, new Date().toISOString()).changes;
  return { txnId, added };
}

const labels = () => Object.fromEntries((process.env.FINANCE_ACCOUNT_LABELS || '').split(',').map((p) => p.split(':').map((x) => x.trim())).filter(([k, v]) => k && v));
function accountFor(bank, last4) {
  const d = open();
  const hit = last4 && d.prepare('SELECT id FROM accounts WHERE last4 = ? LIMIT 1').get(last4);
  if (hit) return hit.id;
  const id = `${bank}-alerts-${last4 || 'x'}`.toLowerCase();
  d.prepare('INSERT OR IGNORE INTO accounts (id, bank, last4, type, label) VALUES (?, ?, ?, ?, ?)').run(id, bank, last4, 'account', labels()[last4] ? `${labels()[last4]} ••${last4}` : `${bank}${last4 ? ' ••' + last4 : ''}`);
  return id;
}

// Start over: clear transactions (your category rules stay), then re-read this month's alerts + statements.
export async function rebuild() {
  const d = open();
  // Categories you set by hand survive a rebuild (transaction ids are stable).
  const manual = d.prepare('SELECT id, category, kind FROM txns WHERE manual = 1').all();
  d.exec('DELETE FROM txns; DELETE FROM imports; DELETE FROM accounts;');
  d.prepare('DELETE FROM emails WHERE at < ? OR body IS NULL').run(keepFrom()); // old ones, and ones saved before texts were kept
  const files = importFolder();
  // Re-read the alerts we already have (twice: the second pass knows all your accounts, for transfers).
  const stored = d.prepare('SELECT id, at, sender, subject, body FROM emails ORDER BY at').all();
  for (let pass = 0; pass < 2; pass++) {
    if (pass) d.exec("DELETE FROM txns WHERE source = 'gmail'");
    for (const e of stored) emailToTxn({ id: e.id, at: e.at, from: e.sender, subject: e.subject, text: e.body });
  }
  matchTransfers();
  const keep = d.prepare('UPDATE txns SET category = ?, kind = ?, manual = 1 WHERE id = ?');
  for (const m of manual) keep.run(m.category, m.kind, m.id);
  let email = null;
  if (gmail.status().connected) email = await syncEmail();
  return { from: keepFrom(), statements: files, email, txns: d.prepare('SELECT COUNT(*) n FROM txns').get().n };
}

// Drop transactions older than the window (after the month changes).
export function prune() {
  return open().prepare('DELETE FROM txns WHERE date < ?').run(keepFrom()).changes;
}

// Re-run the rules over everything you haven't categorised by hand (after rules change).
export function recategorize() {
  const d = open();
  const rows = d.prepare('SELECT t.id, t.desc, t.amount, a.last4 FROM txns t LEFT JOIN accounts a ON a.id = t.account WHERE t.manual = 0').all();
  const up = d.prepare('UPDATE txns SET merchant = ?, kind = ?, category = ? WHERE id = ?');
  d.exec('BEGIN');
  for (const r of rows) {
    const c = classify({ desc: r.desc, debit: r.amount < 0 ? -r.amount : 0, credit: r.amount > 0 ? r.amount : 0 }, { selfNames: selfNames() });
    const [kind, category] = incomeKind(c.kind, c.category, r.last4);
    up.run(c.merchant, kind, category, r.id);
  }
  d.exec('COMMIT');
  matchTransfers();
  return rows.length;
}

// You changed a transaction's category: remember it for this merchant and apply to the others.
export function setCategory(id, category, { learn = true } = {}) {
  if (!CATEGORIES.includes(category) && !SPECIAL[category]) throw new Error('unknown category');
  const d = open();
  const t = d.prepare('SELECT merchant, amount FROM txns WHERE id = ?').get(id);
  if (!t) throw new Error('no such transaction');
  const kind = SPECIAL[category] || (t.amount > 0 ? 'refund' : 'spend');
  d.prepare('UPDATE txns SET category = ?, kind = ?, manual = 1 WHERE id = ?').run(category, kind, id);
  if (learn && t.merchant && t.merchant.length >= 3 && !/^(Unknown|Atm Cash)$/i.test(t.merchant)) {
    saveRule(t.merchant, category, t.amount > 0 ? 'in' : 'out');
    d.prepare('UPDATE txns SET category = ?, kind = ? WHERE merchant = ? AND manual = 0 AND (amount < 0) = (? < 0)').run(category, kind, t.merchant, t.amount);
  }
  return d.prepare('SELECT * FROM txns WHERE id = ?').get(id);
}

// Everything the Finance tab shows for one month (YYYY-MM), plus "today".
export function summary(month, today = new Date().toLocaleDateString('en-CA')) {
  const d = open();
  const latest = d.prepare('SELECT max(date) d FROM txns').get().d;
  // Default: this month if it has spending, else the latest month that does.
  month ||= d.prepare(`SELECT substr(date,1,7) m FROM txns WHERE kind IN ('spend','fee') GROUP BY m HAVING -SUM(amount) > 0 ORDER BY m DESC LIMIT 1`).get()?.m
    || (latest || today).slice(0, 7);
  const [y, m] = month.split('-').map(Number);
  const prev = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
  const spendSql = `SELECT COALESCE(-SUM(amount), 0) v FROM txns WHERE kind IN ('spend','fee','refund')`;
  // Compare with last month up to the same day of the month (or the latest data day).
  const upto = (latest && latest.startsWith(month) ? latest : `${month}-31`).slice(8, 10);
  const total = d.prepare(`${spendSql} AND substr(date,1,7) = ?`).get(month).v;
  const prevSame = d.prepare(`${spendSql} AND substr(date,1,7) = ? AND substr(date,9,2) <= ?`).get(prev, upto).v;
  const prevTotal = d.prepare(`${spendSql} AND substr(date,1,7) = ?`).get(prev).v;
  const days = d.prepare(`SELECT date, -SUM(amount) v FROM txns WHERE kind IN ('spend','fee','refund') AND substr(date,1,7) = ? GROUP BY date ORDER BY date`).all(month);
  const cats = d.prepare(`SELECT category, -SUM(amount) v, COUNT(*) n FROM txns WHERE kind IN ('spend','fee','refund') AND substr(date,1,7) = ? GROUP BY category HAVING v > 0 ORDER BY v DESC`).all(month);
  const merchants = d.prepare(`SELECT merchant, category, -SUM(amount) v, COUNT(*) n FROM txns WHERE kind IN ('spend','fee') AND substr(date,1,7) = ? GROUP BY merchant ORDER BY v DESC LIMIT 8`).all(month);
  const other = d.prepare(`SELECT kind, SUM(amount) v, COUNT(*) n FROM txns WHERE kind IN ('income','invest','transfer','borrow','repay','pass','moneyin') AND substr(date,1,7) = ? GROUP BY kind`).all(month);
  const txns = d.prepare(`SELECT t.id, t.date, t.merchant, t.desc, t.amount, t.kind, t.category, t.manual, a.label account
    FROM txns t LEFT JOIN accounts a ON a.id = t.account WHERE substr(t.date,1,7) = ? ORDER BY t.date DESC, t.rowid DESC`).all(month);
  const todaySpend = d.prepare(`${spendSql} AND date = ?`).get(today).v;
  const months = d.prepare(`SELECT DISTINCT substr(date,1,7) m FROM txns ORDER BY m DESC`).all().map((r) => r.m);
  return {
    month, prev, latest, today, todaySpend, total, prevSame, prevTotal, uptoDay: Number(upto),
    days, categories: cats, merchants, other: Object.fromEntries(other.map((o) => [o.kind, { total: o.v, count: o.n }])),
    txns, months, accounts: d.prepare('SELECT * FROM accounts').all(), categoryList: CATEGORIES, special: Object.keys(SPECIAL),
    currency: process.env.FINANCE_CURRENCY || 'INR',
  };
}

export function stats() {
  const d = open();
  return { txns: d.prepare('SELECT COUNT(*) n FROM txns').get().n, imports: d.prepare('SELECT * FROM imports').all() };
}
