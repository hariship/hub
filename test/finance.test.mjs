// Finance readers and rules, on made-up statements (no real data in the repo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseDate, parseAmount, parseStatement } from '../src/finance/parse.js';
import { merchantOf, classify } from '../src/finance/categorize.js';

test('dates and amounts in Indian statement formats', () => {
  assert.equal(parseDate('05/08/26'), '2026-08-05');
  assert.equal(parseDate('05-08-2026'), '2026-08-05');
  assert.equal(parseDate('05-Aug-2026'), '2026-08-05');
  assert.equal(parseDate('Opening Balance'), null);
  assert.equal(parseAmount('1,23,456.50'), 123456.5);
  assert.equal(parseAmount('  450.00 Dr'), 450);
  assert.equal(parseAmount(''), 0);
});

test('reads a CSV statement with header lines above the table', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fin-')), 'axis_statement.csv');
  fs.writeFileSync(f, [
    'Some Bank Ltd', 'Account No : XXXXXXXX1234', '',
    'Tran Date,CHQNO,PARTICULARS,DR,CR,BAL,SOL',
    '01-08-2026,,UPI/P2M/123456789012/Example Foods/Paymen/SOME BANK, 250.00 ,, 9750.00 ,1',
    '02-08-2026,,REFUND/RAZ*Example Foods/02-AUG-26,, 250.00 , 10000.00 ,1',
    '', 'Statement summary,,,,,,',
  ].join('\n'));
  const { account, txns } = parseStatement(f);
  assert.equal(account.last4, '1234');
  assert.equal(account.bank, 'AXIS'); // from the file name
  assert.equal(txns.length, 2);
  assert.deepEqual([txns[0].date, txns[0].debit, txns[1].credit], ['2026-08-01', 250, 250]);
});

test('merchant names from common narrations', () => {
  assert.equal(merchantOf('UPI-EXAMPLE FOODS-examplefoods@hdfcbank-HDFC0MERUPI-123456789012-PAY'), 'Example Foods');
  assert.equal(merchantOf('POS 416021XXXXXX1234 123456789012 05AUG26 12:30:00 BANGALORE SWIGGY IN'), 'Swiggy');
  assert.equal(merchantOf('ACH D- EXAMPLE FINANCE-123456'), 'Example Finance');
  assert.equal(merchantOf('ATM-CASH/+SOME STREET/CITY/123456'), 'ATM cash');
});

test('spending, refunds, transfers to yourself and investments', () => {
  const me = { selfNames: ['alex example'] };
  assert.deepEqual(classify({ desc: 'POS 4160XX 1234 05AUG26 12:30:00 SWIGGY', debit: 300 }, me).category, 'Food');
  assert.equal(classify({ desc: 'REFUND/RAZ*Swiggy/02-AUG-26', credit: 300 }, me).kind, 'refund');
  assert.equal(classify({ desc: 'IB FUNDS TRANSFER DR-12345678901234-ALEX EXAMPLE', debit: 5000 }, me).kind, 'transfer');
  assert.equal(classify({ desc: 'RD/123456789012345/ALEX EXAMPLE', debit: 2000 }, me).kind, 'invest');
  assert.equal(classify({ desc: 'NEFT CR-ABCD0123456-EXAMPLE EMPLOYER PVT LTD-ALEX', credit: 90000 }, { selfNames: [] }).kind, 'income');
  assert.equal(classify({ desc: 'UPI-SAM PERSON-sam.person@okaxis-UTIB0000-123456789012-UPI', debit: 500 }, me).category, 'People');
});

test('bank alert emails → transactions (made-up examples)', async () => {
  const { parseAlert } = await import('../src/finance/gmail.js');
  const at = '2026-11-20T10:00:00.000Z';
  const upi = parseAlert({ from: 'alerts@examplebank.net', subject: 'You have done a UPI txn',
    text: 'Dear Customer, Rs.450.00 has been debited from account **1234 to VPA examplefoods@icici EXAMPLE FOODS on 20-11-26. Your UPI transaction reference number is 123456.', at });
  assert.equal(upi.debit, 450); assert.equal(upi.last4, '1234'); assert.equal(upi.date, '20-11-26'); assert.match(upi.desc, /^UPI EXAMPLE FOODS/);
  const card = parseAlert({ from: 'alerts@examplebank.com', subject: 'Transaction alert',
    text: 'INR 1,299.00 spent on your credit card ending 9876 at EXAMPLE STORE on 21-Nov-26. Available limit…', at });
  assert.equal(card.debit, 1299); assert.equal(card.last4, '9876'); assert.match(card.desc, /^CARD EXAMPLE STORE/);
  const credit = parseAlert({ from: 'alerts@examplebank.net', subject: 'Credit alert',
    text: 'Rs.2000.00 is successfully credited to your account **1234 by VPA sam@okaxis SAM PERSON on 22-11-26.', at });
  assert.equal(credit.credit, 2000); assert.equal(credit.debit, 0);
  assert.equal(parseAlert({ from: 'alerts@examplebank.net', subject: 'OTP', text: 'Your OTP for Rs.500.00 will be debited…', at }), null);
  assert.equal(parseAlert({ from: 'alerts@examplebank.net', subject: 'Hello', text: 'Your statement is ready', at }), null);
});

test('alert emails: security footers mentioning OTP are still transactions', async () => {
  const { parseAlert } = await import('../src/finance/gmail.js');
  const at = '2026-11-20T10:00:00.000Z';
  const axis = parseAlert({ from: 'alerts@example.bank.in', subject: 'INR 250.00 was debited from your A/c no. XX1234.',
    text: "Here's the summary of your transaction: Amount Debited: INR 250.00 Account Number: XX1234 Date & Time: 20-11-26, 10:00:00 IST Transaction Info: UPI/P2M/123456789012/EXAMPLE DAIRY If this transaction was not initiated by you… Never share your OTP with anyone.", at });
  assert.equal(axis.debit, 250); assert.equal(axis.last4, '1234'); assert.equal(axis.desc, 'UPI/P2M/123456789012/EXAMPLE DAIRY');
  const auto = parseAlert({ from: 'alerts@example.bank.in', subject: 'Auto Pay of INR 1999.00 for EXAMPLE SUB processed',
    text: 'Auto Pay for e-mandate of INR 1999.00 for EXAMPLE SUB has been processed on your Credit Card no. XX9876. Do not share OTP.', at });
  assert.equal(auto.debit, 1999); assert.match(auto.desc, /^CARD EXAMPLE SUB/);
  assert.equal(parseAlert({ from: 'a@b.in', subject: 'OTP For online Ecom Transaction', text: '123456 is the OTP for the transaction of INR 99.00 at SHOP', at }), null);
  assert.equal(parseAlert({ from: 'a@b.in', subject: 'Upcoming autopay transaction', text: 'INR 999.00 will be debited on 01-12-26', at }), null);
});

test('alert emails: "from account 1234 to account *5678" is your 1234 paying 5678', async () => {
  const { parseAlert } = await import('../src/finance/gmail.js');
  const t = parseAlert({ from: 'alerts@examplebank.net', subject: 'You have done a UPI txn',
    text: 'Dear Customer, Rs.5000.00 has been debited from account 1234 to account *5678 on 04-11-26.Your UPI transaction reference number is 123.', at: '2026-11-04T10:00:00Z' });
  assert.equal(t.last4, '1234'); assert.equal(t.otherLast4, '5678'); assert.equal(t.debit, 5000); assert.match(t.desc, /5678/);
});
