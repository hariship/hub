// Read a bank statement (Excel .xls/.xlsx or CSV) into plain transactions.
// Works by finding the header row and mapping columns by name, so most Indian bank
// statements (HDFC, Axis, ICICI, SBI, Kotak…) work without bank-specific code.
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';

const COLS = {
  date: /^(tran(saction)?\.?\s*)?date$|^txn\s*date$|^value\s*date$|^date$/i,
  desc: /narration|particulars|description|remarks|details/i,
  ref: /ref|chq|cheque/i,
  debit: /withdrawal|debit|^dr\.?$/i,
  credit: /deposit|credit|^cr\.?$/i,
  balance: /balance|^bal\.?$/i,
};
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// → 'YYYY-MM-DD' or null. Indian statements are day-first.
export function parseDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && v > 20000 && v < 80000) { // Excel serial date
    const d = XLSX.SSF.parse_date_code(v);
    return d ? `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}` : null;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return valid(y, Number(m[2]), Number(m[1]));
  }
  m = s.match(/^(\d{1,2})[\s/-]([A-Za-z]{3})[a-z]*[\s/-](\d{2,4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return valid(y, MONTHS[m[2].toLowerCase()], Number(m[1]));
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? valid(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}
function valid(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function parseAmount(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return Math.abs(v);
  const s = String(v).replace(/[,₹\s]|INR|Rs\.?/gi, '').replace(/(cr|dr)$/i, '');
  const n = Number(s);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

// Account details from the lines above the table (never stored in full: last 4 digits only).
function accountInfo(topText, file) {
  const bank = (topText.match(/\b(HDFC|AXIS|ICICI|KOTAK|SBI|STATE BANK|YES BANK|IDFC|INDUSIND|FEDERAL|CANARA|BOB|BANK OF BARODA|PNB)\b/i)?.[1] || '')
    .toUpperCase().replace('STATE BANK', 'SBI').replace('BANK OF BARODA', 'BOB');
  const acc = topText.match(/(?:a\/?c|account)\s*(?:no|number|num)?\.?\s*[:-]?\s*([X*\d][X*\d\s-]{5,})/i)?.[1]?.replace(/\D/g, '') || '';
  const type = (topText.match(/(savings|current|salary|nre|nro|overdraft|credit card)/i)?.[1]
    || path.basename(file).match(/(savings|current|salary|credit)/i)?.[1] || '').toLowerCase();
  const fromName = path.basename(file).match(/\b(hdfc|axis|icici|kotak|sbi|yes|idfc|indusind|federal|canara|bob|pnb)/i)?.[1]?.toUpperCase();
  return { bank: bank || fromName || 'BANK', last4: acc.slice(-4), type: type || 'savings' };
}

// file → { account: {bank,last4,type}, txns: [{date, desc, ref, debit, credit, balance}] }
export function parseStatement(file) {
  const wb = XLSX.read(fs.readFileSync(file), { type: 'buffer', raw: true, cellDates: false });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
  const h = rows.findIndex((r) => r.some((c) => COLS.desc.test(String(c))) && r.some((c) => COLS.date.test(String(c).trim())));
  if (h < 0) throw new Error(`${path.basename(file)}: couldn't find the transaction table (no Date/Narration header)`);
  const hdr = rows[h].map((c) => String(c).trim());
  const col = {};
  for (const [k, re] of Object.entries(COLS)) col[k] = hdr.findIndex((c, i) => re.test(c) && !Object.values(col).includes(i));
  if (col.date < 0 || col.desc < 0 || (col.debit < 0 && col.credit < 0)) throw new Error(`${path.basename(file)}: unrecognised columns ${hdr.join(' | ')}`);
  const topText = rows.slice(0, h).map((r) => r.join(' ')).join('\n');
  const txns = [];
  for (const r of rows.slice(h + 1)) {
    const date = parseDate(r[col.date]);
    if (!date) { if (txns.length && !String(r[col.date]).trim() && !String(r[col.desc]).trim()) break; continue; }
    const debit = col.debit >= 0 ? parseAmount(r[col.debit]) : 0;
    const credit = col.credit >= 0 ? parseAmount(r[col.credit]) : 0;
    if (!debit && !credit) continue;
    txns.push({
      date, desc: String(r[col.desc]).replace(/\s+/g, ' ').trim(),
      ref: col.ref >= 0 ? String(r[col.ref]).trim() : '',
      debit, credit, balance: col.balance >= 0 ? parseAmount(r[col.balance]) : null,
    });
  }
  return { account: accountInfo(topText, file), txns };
}
