import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeAutoEnd } from '../src/autoend.js';

test('endsAfterMinutes ends that many minutes later, back to previous', () => {
  const from = Date.parse('2026-01-05T10:00:00');
  assert.deepEqual(computeAutoEnd({ endsAfterMinutes: 60 }, from), { at: from + 3600_000, then: 'previous' });
});

test('endsAt is the next occurrence of that local time', () => {
  const night = new Date('2026-01-05T23:30:00').getTime();
  const r = computeAutoEnd({ endsAt: '09:00', then: 'in' }, night);
  assert.equal(new Date(r.at).getDate(), 6);
  assert.equal(new Date(r.at).getHours(), 9);
  assert.equal(r.then, 'in');
  const early = new Date('2026-01-05T07:00:00').getTime(); // before 9 → same day
  assert.equal(new Date(computeAutoEnd({ endsAt: '09:00' }, early).at).getDate(), 5);
});

test('presets without an end never end', () => {
  assert.equal(computeAutoEnd({ label: 'In' }), null);
  assert.equal(computeAutoEnd(undefined), null);
});

test('inbox: old messages cleared, cap keeps newest, corrupt lines skipped', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-test-'));
  fs.mkdirSync(path.join(home, '.status-hub'));
  const day = 86_400_000, now = Date.now();
  const e = (daysAgo, text = 'hi') => JSON.stringify({ at: new Date(now - daysAgo * day).toISOString(), chat: 'A', text, action: 'replied' });
  fs.writeFileSync(path.join(home, '.status-hub', 'inbox.jsonl'), [e(40), e(31), e(5), 'not json', e(1), e(0)].join('\n') + '\n');
  process.env.HOME = home;
  process.env.INBOX_KEEP_DAYS = '30';
  process.env.INBOX_MAX_MESSAGES = '2';
  const wa = await import('../src/whatsapp.js?t=' + now); // fresh module with this HOME
  assert.equal(wa.readInbox().length, 5);          // corrupt line skipped
  assert.equal(wa.cleanupInbox(), 3);              // 40- and 31-day-old gone, then the cap of 2 drops the 5-day one
  assert.equal(wa.readInbox().length, 2);
  const onDisk = fs.readFileSync(path.join(home, '.status-hub', 'inbox.jsonl'), 'utf8').trim().split('\n');
  assert.equal(onDisk.length, 2);
  assert.equal(fs.existsSync(path.join(home, '.status-hub', 'inbox.jsonl.tmp')), false);
  process.env.INBOX_KEEP_DAYS = '0'; process.env.INBOX_MAX_MESSAGES = '5000';
  assert.equal(wa.cleanupInbox(), 0);              // 0 = keep forever
  fs.rmSync(home, { recursive: true });
});
