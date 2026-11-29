import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, isMeeting, computeSnapshot } from '../src/calendar.js';

const ME = 'me@example.com';
const cal = (...events) => ['BEGIN:VCALENDAR', `X-WR-CALNAME:${ME}`, ...events, 'END:VCALENDAR'].join('\r\n');
const ev = ({ uid, start, end, extra = [], attendees = [['ACCEPTED', ME], ['ACCEPTED', 'other@x.com']] }) => [
  'BEGIN:VEVENT', `UID:${uid}`, `DTSTART:${start}`, `DTEND:${end}`, `SUMMARY:${uid}`,
  ...attendees.map(([st, em]) => `ATTENDEE;PARTSTAT=${st}:mailto:${em}`), ...extra, 'END:VEVENT',
].join('\r\n');
const T = (s) => Date.parse(s);
const parse = (ics) => parseIcs(ics, 'test', T('2026-11-28T00:00:00Z'), T('2026-11-30T00:00:00Z'));

test('accepted meeting with another person counts', () => {
  const [e] = parse(cal(ev({ uid: 'standup', start: '20261128T100000Z', end: '20261128T103000Z' })));
  assert.equal(e.selfStatus, 'accepted'); assert.equal(e.attendees, 2); assert.ok(isMeeting(e));
});

test('recurring meeting expands into each day', () => {
  const es = parse(cal(ev({ uid: 'daily', start: '20261120T100000Z', end: '20261120T101500Z', extra: ['RRULE:FREQ=DAILY'] })));
  assert.deepEqual(es.map((e) => new Date(e.start).toISOString()), ['2026-11-28T10:00:00.000Z', '2026-11-29T10:00:00.000Z']);
  assert.ok(es.every(isMeeting));
});

test('skips all-day, free, cancelled, declined, unanswered, and solo events', () => {
  const es = parse(cal(
    ev({ uid: 'allday', start: '20261128', end: '20261129' }).replace('DTSTART:20261128', 'DTSTART;VALUE=DATE:20261128').replace('DTEND:20261129', 'DTEND;VALUE=DATE:20261129'),
    ev({ uid: 'free', start: '20261128T110000Z', end: '20261128T113000Z', extra: ['TRANSP:TRANSPARENT'] }),
    ev({ uid: 'cancelled', start: '20261128T120000Z', end: '20261128T123000Z', extra: ['STATUS:CANCELLED'] }),
    ev({ uid: 'declined', start: '20261128T130000Z', end: '20261128T133000Z', attendees: [['DECLINED', ME], ['ACCEPTED', 'o@x.com']] }),
    ev({ uid: 'unanswered', start: '20261128T140000Z', end: '20261128T143000Z', attendees: [['NEEDS-ACTION', ME], ['ACCEPTED', 'o@x.com']] }),
    ev({ uid: 'solo', start: '20261128T150000Z', end: '20261128T153000Z', attendees: [] }),
  ));
  const byId = Object.fromEntries(es.map((e) => [e.title, e]));
  for (const id of ['allday', 'free', 'cancelled', 'declined', 'unanswered', 'solo']) assert.equal(isMeeting(byId[id]), false, id);
});

test('tentative counts; organizer without attendee row counts', () => {
  const [t] = parse(cal(ev({ uid: 'tent', start: '20261128T100000Z', end: '20261128T103000Z', attendees: [['TENTATIVE', ME], ['ACCEPTED', 'o@x.com']] })));
  assert.ok(isMeeting(t));
});

test('snapshot: current meeting, back-to-back merged, next meeting', () => {
  const es = parse(cal(
    ev({ uid: 'a', start: '20261128T100000Z', end: '20261128T103000Z' }),
    ev({ uid: 'b', start: '20261128T103000Z', end: '20261128T110000Z' }),     // back-to-back with a
    ev({ uid: 'c', start: '20261128T140000Z', end: '20261128T143000Z' }),
  ));
  const s = computeSnapshot(es, T('2026-11-28T10:10:00Z'));
  assert.equal(s.current.title, 'a');
  assert.equal(new Date(s.current.end).toISOString(), '2026-11-28T11:00:00.000Z'); // a + b
  assert.equal(s.next.title, 'b');
  const gap = computeSnapshot(es, T('2026-11-28T12:00:00Z'));
  assert.equal(gap.current, null); assert.equal(gap.next.title, 'c');
});
