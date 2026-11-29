// Narration → { merchant, kind, category }.
// kind: spend | income | transfer | invest | refund | fee
// Category rules: built-in defaults below, overridden by your own ~/.hub/finance/rules.json
// (written when you re-categorise something in the app).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hubPath } from '../paths.js';

export const FINANCE_DIR = hubPath('finance');
const RULES_FILE = path.join(FINANCE_DIR, 'rules.json');

export const CATEGORIES = ['Food', 'Groceries', 'Shopping', 'Commute', 'Travel', 'Bills', 'Subscriptions', 'Health', 'Home', 'Pets',
  'Entertainment', 'Education', 'People', 'Cash', 'Card bills', 'EMI & Loans', 'Insurance', 'Investments', 'Taxes', 'Fees', 'Other'];

// keyword (lower-case, matched against the merchant / narration) → category
const DEFAULT_RULES = {
  swiggy: 'Food', zomato: 'Food', eatfit: 'Food', dominos: 'Food', starbucks: 'Food', mcdonald: 'Food', 'burger king': 'Food',
  kfc: 'Food', restaurant: 'Food', cafe: 'Food', chaayos: 'Food', bakery: 'Food', 'third wave': 'Food',
  bbnow: 'Groceries', bigbasket: 'Groceries', blinkit: 'Groceries', zepto: 'Groceries', instamart: 'Groceries', dmart: 'Groceries',
  'more retail': 'Groceries', 'ratnadeep': 'Groceries', 'nature': 'Groceries', 'fresh': 'Groceries',
  amazon: 'Shopping', flipkart: 'Shopping', myntra: 'Shopping', ajio: 'Shopping', nykaa: 'Shopping', 'hennes': 'Shopping', 'h&m': 'Shopping',
  zara: 'Shopping', decathlon: 'Shopping', ikea: 'Shopping', meesho: 'Shopping', tatacliq: 'Shopping', croma: 'Shopping',
  uber: 'Commute', ola: 'Commute', rapido: 'Commute', redbus: 'Travel', irctc: 'Travel', makemytrip: 'Travel', indigo: 'Travel',
  'air india': 'Travel', vistara: 'Travel', akasa: 'Travel', metro: 'Commute', fastag: 'Commute', petrol: 'Commute', fuel: 'Commute',
  hpcl: 'Commute', iocl: 'Commute', 'indian oil': 'Commute', bpcl: 'Commute', 'shell': 'Commute', 'namma yatri': 'Commute', 'auto rickshaw': 'Commute', 'bmtc': 'Commute', 'parking': 'Commute',
  airtel: 'Bills', jio: 'Bills', vodafone: 'Bills', ' vi ': 'Bills', bescom: 'Bills', electricity: 'Bills', bwssb: 'Bills',
  broadband: 'Bills', 'act fibernet': 'Bills', 'tata play': 'Bills', gas: 'Bills', 'bharat gas': 'Bills', indane: 'Bills',
  netflix: 'Subscriptions', spotify: 'Subscriptions', youtube: 'Subscriptions', google: 'Subscriptions', apple: 'Subscriptions',
  'prime video': 'Subscriptions', hotstar: 'Subscriptions', openai: 'Subscriptions', chatgpt: 'Subscriptions', anthropic: 'Subscriptions',
  claude: 'Subscriptions', github: 'Subscriptions', notion: 'Subscriptions', icloud: 'Subscriptions',
  pharmacy: 'Health', apollo: 'Health', medplus: 'Health', '1mg': 'Health', netmeds: 'Health', hospital: 'Health', clinic: 'Health',
  diagnostic: 'Health', 'cult': 'Health', 'gym': 'Health',
  'star health': 'Insurance', insurance: 'Insurance', lic: 'Insurance', 'hdfc life': 'Insurance', 'icici pru': 'Insurance',
  'tata aia': 'Insurance',
  'gpay utility': 'Bills', 'google digital': 'Bills', 'dairy': 'Groceries', 'country delight': 'Groceries', 'milk': 'Groceries',
  'supermarket': 'Groceries', 'super market': 'Groceries', 'vegetables': 'Groceries', 'fruits': 'Groceries', 'mart': 'Groceries', 'tiffin': 'Food', 'hotel': 'Food', 'darshini': 'Food',
  'paws': 'Pets', 'pets': 'Pets', 'pet ': 'Pets', 'vet ': 'Pets', 'supertails': 'Pets', 'heads up for tails': 'Pets',
  agoda: 'Travel', vexere: 'Travel', railway: 'Travel', 'booking.com': 'Travel', airbnb: 'Travel', 'cleartrip': 'Travel', 'ixigo': 'Travel',
  adobe: 'Subscriptions', figma: 'Subscriptions', canva: 'Subscriptions', 'microsoft': 'Subscriptions', 'zoom': 'Subscriptions',
  smfg: 'EMI & Loans', 'tata capital': 'EMI & Loans', 'hdb fin': 'EMI & Loans', uidai: 'Fees', 'hlic': 'Insurance', 'acko': 'Insurance', 'policybazaar': 'Insurance',
  moneyview: 'EMI & Loans', 'bajaj fin': 'EMI & Loans', 'incred': 'EMI & Loans', 'emi': 'EMI & Loans', 'loan': 'EMI & Loans',
  'home credit': 'EMI & Loans', 'kreditbee': 'EMI & Loans', 'navi': 'EMI & Loans', 'slice': 'EMI & Loans',
  zerodha: 'Investments', groww: 'Investments', 'mutual fund': 'Investments', ' sip': 'Investments', 'kuvera': 'Investments',
  'indmoney': 'Investments', 'nps': 'Investments', 'ppf': 'Investments',
  'tax payment': 'Taxes', 'income tax': 'Taxes', 'gst': 'Taxes', 'igst': 'Fees', markup: 'Fees', charges: 'Fees', 'annual fee': 'Fees',
  bookmyshow: 'Entertainment', pvr: 'Entertainment', inox: 'Entertainment', district: 'Entertainment', steam: 'Entertainment',
  udemy: 'Education', coursera: 'Education', byju: 'Education', unacademy: 'Education',
  'urban company': 'Home', 'maintenan': 'Home', 'nobroker': 'Home', rent: 'Home', 'housing': 'Home', 'maintenance': 'Home',
};

export function userRules() { try { return JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')); } catch { return {}; } }
// Categories that are neither spending nor income.
export const SPECIAL = { Transfer: 'transfer', Income: 'income', 'Money in': 'moneyin', Investments: 'invest', Borrowed: 'borrow', Repayment: 'repay', 'Pass-through': 'pass' };

// A rule is "Category" or, when it depends on direction, { "in": "Borrowed", "out": "Repayment" }.
export function saveRule(keyword, category, direction) {
  const r = userRules(), k = keyword.toLowerCase().trim();
  if (direction) r[k] = { ...(typeof r[k] === 'object' ? r[k] : typeof r[k] === 'string' ? { in: r[k], out: r[k] } : {}), [direction]: category };
  else r[k] = category;
  fs.mkdirSync(FINANCE_DIR, { recursive: true });
  fs.writeFileSync(RULES_FILE, JSON.stringify(r, null, 2));
}

const title = (s) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\s+/g, ' ').trim();
const clean = (s) => title(String(s || '')
  .replace(/^(raz|ptm|pay|cf|bd|pu)\*/i, '')
  .replace(/\b(upi|autopay)\b/gi, ' ')
  .replace(/\b(pvt|private|ltd|limited|llp|india|in|inc|technologies|tech|retail|services?)\b\.?/gi, ' '));

// The bit of the narration that names who you paid / who paid you.
export function merchantOf(desc) {
  const d = desc.trim();
  let m;
  if ((m = d.match(/^UPI[ -]AUTOPAY[ -]+(.+?)(?:-|\s{2}|$)/i))) return clean(m[1].replace(/\b\S+@\S+/g, ''));       // UPI AutoPay mandates
  if ((m = d.match(/^UPI-([^-]+)-/i))) return clean(m[1]);                                             // HDFC UPI-NAME-vpa@bank-…
  if ((m = d.match(/^REV-UPI-[^-]*-([^-@]+)/i))) return clean(m[1]);
  if ((m = d.match(/^UPI\/P2[MA]\/\d+\/([^/]+)/i))) return clean(m[1]);                               // Axis UPI/P2M/ref/NAME/…
  if ((m = d.match(/^POS \S+ \S+ \S+ [\d:]+ (?:\S+ )?(.+)$/i))) return clean(m[1].replace(/^(BANGALORE|BENGALURU|MUMBAI|DELHI|CHENNAI|HYDERABAD|PUNE)\s+/i, '').replace(/^\d+\s+/, ''));
  if ((m = d.match(/^(?:POS|ECOM PUR)\/([^/]+)/i))) return clean(m[1]);                               // Axis POS/NAME/city/…
  if ((m = d.match(/^ME DC SI \S+ (.+)$/i))) return clean(m[1]);                                      // HDFC card standing instruction
  if ((m = d.match(/^ACH [DC]- ?([^-]+)/i))) return clean(m[1]);
  if ((m = d.match(/^NEFT (?:DR|CR)-[^-]+-([^-]+)/i))) return clean(m[1]);
  if ((m = d.match(/^NEFT\/[^/]+\/([^/]+)/i))) return clean(m[1]);
  if ((m = d.match(/^IMPS(?:-\d+-|\/P2A\/\d+\/)([^-/]+)/i))) return clean(m[1]);
  if ((m = d.match(/^IB FUNDS TRANSFER (?:DR|CR)-\d+-(.+)$/i))) return clean(m[1]);
  if ((m = d.match(/^(?:UPI|CARD|BANK|TXN) (.+)$/))) return clean(m[1].replace(/\s*[\w.*-]*@\S+/, '').replace(/^vpa\s+/i, '').replace(/[\/]\d+$/, '')) || 'Unknown'; // from alert emails
  if (/^(ATM|ATW|NWD|EAW)[-/ ]/i.test(d)) return 'ATM cash';
  if (/^CASH DEPOSIT/i.test(d)) return 'Cash deposit';
  if (/^INW\b/i.test(d)) return 'Inward remittance' + ((m = d.match(/\b([A-Z]{3})[\d.]+@/)) ? ` (${m[1]})` : '');
  if (/^DC INTL POS TXN/i.test(d)) return 'Card forex markup';
  if (/^RD[:/]/i.test(d)) return 'Recurring deposit';
  if (/INTEREST|Int\.Pd/i.test(d)) return 'Interest';
  if ((m = d.match(/^INB\/\d+\/([^/]+)/i))) return clean(m[1]);
  return clean(d.replace(/[\d/:*-]+/g, ' ').slice(0, 40)) || 'Unknown';
}

// selfNames: your own name(s) as they appear in narrations (from FINANCE_SELF_NAMES in .env),
// used to spot transfers between your own accounts.
export function classify(t, { selfNames = [] } = {}) {
  const d = t.desc, lower = d.toLowerCase();
  const merchant = merchantOf(d);
  const mine = selfNames.some((n) => n && lower.includes(n.toLowerCase()));
  let kind, category;
  if (t.credit) {
    if (/^(REV|REFUND|PUR-REV)|REVERSAL|REFUND/i.test(d)) kind = 'refund';
    else if (mine) kind = 'transfer';
    else if (/^IB FUNDS TRANSFER CR/i.test(d)) kind = 'transfer';
    else kind = 'income';
  } else {
    if (/^RD[:/]|MUTUAL FUND|\bSIP\b|ZERODHA|GROWW|KUVERA|INDIAN CLEARING CORP|\bICCL\b|BSE STAR|NSE CLEARING|\bCAMS\b|KFIN/i.test(d)) kind = 'invest';
    else if (mine && !/^(POS|ECOM|ME DC|ACH|ATM|ATW|NWD)/i.test(d)) kind = 'transfer'; // to yourself (any rail), but not card buys or cash
    else if (/MARKUP|CHARGES|\bIGST\b|ANNUAL FEE|^DC INTL POS TXN/i.test(d)) kind = 'fee';
    else kind = 'spend';
  }
  // Your own rules may move a payment out of spending/income altogether (Borrowed, Repayment, Pass-through…).
  const hay0 = ` ${merchant} ${d} `.toLowerCase();
  const mineRules = userRules();
  const mk = Object.keys(mineRules).sort((a, b) => b.length - a.length).find((k) => hay0.includes(k));
  if (mk && kind !== 'transfer') {
    const v = mineRules[mk], c = typeof v === 'object' ? v[t.credit ? 'in' : 'out'] : v;
    if (c && SPECIAL[c]) return { merchant, kind: SPECIAL[c], category: c };
  }
  if (kind === 'spend' || kind === 'fee' || kind === 'refund') {
    const hay = hay0;
    const rules = { ...DEFAULT_RULES, ...Object.fromEntries(Object.entries(mineRules).map(([k, v]) => [k, typeof v === 'object' ? v[t.credit ? 'in' : 'out'] : v]).filter(([, v]) => v)) };
    const hit = Object.keys(rules).sort((a, b) => b.length - a.length).find((k) => hay.includes(k));
    category = hit ? rules[hit] : null;
    if (!category) {
      if (/^ATM|^ATW|^NWD/i.test(d)) category = 'Cash';
      else if (/^UPI\/P2A|^IB FUNDS TRANSFER|^IMPS|^NEFT/i.test(d)) category = 'People';
      else if (/AUTOPAY SI-TAD|\bSI-TAD\b|CREDIT CARD|CC PAYMENT|CARD BILL/i.test(d)) category = 'Card bills';
      // UPI to a personal handle (name@okaxis, 98…@ybl) rather than a business one (…@hdfcbank merchant, payu, razorpay)
      else if (/^UPI[-/ ]/i.test(d) && /[-/ ][a-z0-9.*]+@(ok(axis|icici|sbi|hdfcbank)|ybl|axl|ibl|apl|upi|paytm|unitype)\b/i.test(d)
        && !/(merchant|payu|razorpay|cashfree|bharatpe|\.mer\b|store|shop|mart|enterprises|traders|foods?)/i.test(d)) category = 'People';
      else category = kind === 'fee' ? 'Fees' : 'Other';
    }
  } else category = { income: 'Income', transfer: 'Transfer', invest: 'Investments' }[kind];
  return { merchant, kind, category };
}
