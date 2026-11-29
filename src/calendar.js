// Calendar sources → "am I in a meeting right now?"
//   • Google secret iCal links: CAL_<NAME>=https://…/private-…/basic.ics in .env
//   • macOS Calendar (for accounts whose admin disabled iCal links): the StatusHubCalendar
//     helper app writes ~/.status-hub/calendar-mac.json every minute.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const IcalExpander = require('ical-expander');

export const MAC_FILE = path.join(os.homedir(), '.status-hub', 'calendar-mac.json');
const WINDOW_BEFORE_MS = 12 * 3600_000;
const WINDOW_AFTER_MS = 24 * 3600_000;
const ICS_REFRESH_MS = 2 * 60_000;
const BACK_TO_BACK_GAP_MS = 60_000; // meetings this close together count as one stretch

// ---- sources -------------------------------------------------------------

export function icsSources(env = process.env) {
  return Object.entries(env)
    .filter(([k, v]) => /^CAL_[A-Z0-9_]+$/.test(k) && /\/private-/.test(v || ''))
    .map(([k, v]) => ({ name: k.slice(4).toLowerCase(), url: v }));
}

const icsCache = new Map(); // name -> { events, fetchedAt, error }

export async function refreshIcs(force = false) {
  const now = Date.now();
  await Promise.all(icsSources().map(async ({ name, url }) => {
    const prev = icsCache.get(name);
    if (!force && prev && now - prev.fetchedAt < ICS_REFRESH_MS) return;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`); // never log the URL: it's a secret
      const events = parseIcs(await res.text(), name, now - WINDOW_BEFORE_MS, now + WINDOW_AFTER_MS);
      icsCache.set(name, { events, fetchedAt: now, error: null });
    } catch (e) {
      icsCache.set(name, { events: prev?.events || [], fetchedAt: now, error: e.message });
    }
  }));
}

// Parse one Google iCal feed into normalized events between from..to (ms).
export function parseIcs(ics, source, from, to) {
  // For a primary Google calendar, X-WR-CALNAME is the owner's email.
  const owner = (ics.match(/^X-WR-CALNAME:(.+)$/m)?.[1] || '').trim().toLowerCase();
  const { events, occurrences } = new IcalExpander({ ics, maxIterations: 2000 }).between(new Date(from), new Date(to));
  const items = [
    ...events.map((e) => ({ ev: e, start: e.startDate, end: e.endDate })),
    ...occurrences.map((o) => ({ ev: o.item, start: o.startDate, end: o.endDate })),
  ];
  return items.map(({ ev, start, end }) => {
    const comp = ev.component;
    const attendees = ev.attendees.map((a) => ({
      email: String(a.getFirstValue() || '').replace(/^mailto:/i, '').toLowerCase(),
      status: String(a.getParameter('partstat') || 'NEEDS-ACTION').toLowerCase(),
    }));
    const me = attendees.find((a) => a.email === owner);
    const organizer = String(comp.getFirstPropertyValue('organizer') || '').replace(/^mailto:/i, '').toLowerCase();
    return {
      source,
      key: `${source}:${ev.uid}:${start.toJSDate().getTime()}`,
      title: ev.summary || '(no title)',
      start: start.toJSDate().getTime(),
      end: end.toJSDate().getTime(),
      allDay: start.isDate,
      free: String(comp.getFirstPropertyValue('transp') || '').toUpperCase() === 'TRANSPARENT',
      cancelled: String(comp.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED',
      selfStatus: me ? me.status : organizer && organizer === owner ? 'accepted' : attendees.length ? 'not-invited' : 'none',
      attendees: attendees.length,
    };
  });
}

// The helper app's JSON (macOS Calendar, for accounts without iCal links).
export function readMac(file = MAC_FILE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ageMs = Date.now() - Date.parse(j.generatedAt);
    return {
      events: (j.events || []).map((e) => ({ ...e, source: j.source || 'mac', start: Date.parse(e.start), end: Date.parse(e.end) })),
      meta: { name: j.source || 'mac', ok: j.access === 'granted' && ageMs < 5 * 60_000, access: j.access, calendars: j.calendars, ageSec: Math.round(ageMs / 1000) },
    };
  } catch (e) {
    return { events: [], meta: { name: 'mac', ok: false, error: e.code === 'ENOENT' ? 'helper not installed yet' : e.message } };
  }
}

// ---- rules ---------------------------------------------------------------

// A "real" meeting: timed, busy, not cancelled, you haven't declined or ignored it,
// and there's at least one other person.
export function isMeeting(e) {
  return !e.allDay && !e.free && !e.cancelled
    && ['accepted', 'tentative'].includes(e.selfStatus)
    && e.attendees >= 2;
}

// What's on now (merging back-to-back meetings into one stretch) and what's next.
export function computeSnapshot(events, now = Date.now()) {
  const meetings = events.filter(isMeeting).sort((a, b) => a.start - b.start);
  const live = meetings.filter((m) => m.start <= now && now < m.end);
  let current = null;
  if (live.length) {
    const first = live[0];
    let end = Math.max(...live.map((m) => m.end));
    for (const m of meetings) if (m.start > now && m.start <= end + BACK_TO_BACK_GAP_MS && m.end > end) end = m.end;
    current = { key: first.key, title: first.title, source: first.source, start: first.start, end };
  }
  const nextM = meetings.find((m) => m.start > now);
  const next = nextM ? { key: nextM.key, title: nextM.title, source: nextM.source, start: nextM.start, end: nextM.end } : null;
  return { current, next };
}

export function snapshot(now = Date.now()) {
  const mac = readMac();
  const events = [...[...icsCache.values()].flatMap((c) => c.events), ...mac.events];
  const sources = [
    ...icsSources().map(({ name }) => {
      const c = icsCache.get(name);
      return { name, ok: !!c && !c.error, events: c?.events.length ?? 0, error: c?.error || (c ? null : 'not fetched yet') };
    }),
    ...(fs.existsSync(MAC_FILE) || process.env.CAL_MAC === '1' ? [{ ...mac.meta, events: mac.events.length }] : []),
  ];
  return { ...computeSnapshot(events, now), sources };
}
