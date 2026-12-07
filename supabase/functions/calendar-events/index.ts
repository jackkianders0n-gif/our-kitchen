// Supabase Edge Function: calendar-events
// Reads calendar subscription links (.ics, e.g. an iCloud "Public Calendar" link) and returns
// the events in a date range, with repeating events expanded. Browsers can't fetch calendar
// links directly, which is why this runs here. Only signed-in users of the app can call it.
//
// Deploy:  supabase functions deploy calendar-events --no-verify-jwt
// (the sign-in check happens below, which works with both legacy and new Supabase API keys)
//
// Request:  POST { calendars: [{ id, url }], from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }
// Response: { results: { [id]: { events: Event[] } | { error: string } } }
// Event:    { title, allDay: true, start: 'YYYY-MM-DD', end: 'YYYY-MM-DD' (exclusive) }
//        or { title, start, end } where times are ISO in UTC ('...Z'), or local wall-clock
//           time without a 'Z' when the calendar doesn't say which time zone it means.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const DAY = 86400000;
const MAX_BYTES = 5_000_000;
const MAX_EVENTS = 500;

// ---------------------------------------------------------------- time zones
const WINDOWS_TZ: Record<string, string> = {
  'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik',
  'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest', 'E. Europe Standard Time': 'Europe/Chisinau',
  'Eastern Standard Time': 'America/New_York', 'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver', 'Pacific Standard Time': 'America/Los_Angeles',
  'AUS Eastern Standard Time': 'Australia/Sydney', 'UTC': 'UTC',
};
const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmtCache.set(tz, f);
  }
  return f;
}
export function cleanTz(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let tz = raw.replace(/^"|"$/g, '').trim();
  if (WINDOWS_TZ[tz]) tz = WINDOWS_TZ[tz];
  const valid = (z: string) => { try { formatter(z); return true; } catch { return false; } };
  if (valid(tz)) return tz;
  const m = tz.match(/([A-Za-z_]+\/[A-Za-z_+\-0-9]+(?:\/[A-Za-z_+\-0-9]+)?)$/); // "/mozilla.org/.../Europe/London"
  return m && valid(m[1]) ? m[1] : null;
}
// How far ahead of UTC a zone is at a given moment, in ms
function tzOffset(utcMs: number, tz: string) {
  const p: Record<string, string> = {};
  for (const x of formatter(tz).formatToParts(new Date(utcMs))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - utcMs;
}
// Wall-clock time in a zone (written as if it were UTC) -> real UTC time
export function zonedToUtc(wall: number, tz: string) {
  const guess = wall - tzOffset(wall, tz);
  return wall - tzOffset(guess, tz);
}

// ---------------------------------------------------------------- parsing
type Prop = { name: string; params: Record<string, string>; value: string };
type DT = { wall: number; allDay: boolean; utc: boolean; tz: string | null };
type RawEvent = {
  uid: string; title: string; status: string;
  start: DT | null; end: DT | null; duration: number | null;
  rrule: Record<string, string> | null; exdates: DT[]; rdates: DT[]; recurrenceId: DT | null;
};

function parseLine(line: string): Prop | null {
  let i = 0, inQ = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQ = !inQ;
    else if (c === ':' && !inQ) break;
  }
  if (i >= line.length) return null;
  const head = line.slice(0, i), value = line.slice(i + 1);
  const parts = head.match(/(?:[^;"]|"[^"]*")+/g) || [head];
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: parts[0].toUpperCase(), params, value };
}
const unescapeText = (s: string) => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').replace(/\s+/g, ' ').trim();

export function parseDT(value: string, params: Record<string, string> = {}, calTz: string | null = null): DT | null {
  const v = value.trim();
  let m = v.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m || params.VALUE === 'DATE') {
    m = m || v.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return null;
    return { wall: Date.UTC(+m[1], +m[2] - 1, +m[3]), allDay: true, utc: false, tz: null };
  }
  m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i);
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  if (m[7]) return { wall, allDay: false, utc: true, tz: null };
  return { wall, allDay: false, utc: false, tz: cleanTz(params.TZID) || calTz };
}
function parseDuration(s: string): number | null {
  const m = s.trim().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
  if (!m) return null;
  const ms = (((+m[2] || 0) * 7 + (+m[3] || 0)) * 24 * 3600 + (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0)) * 1000;
  return m[1] === '-' ? -ms : ms;
}
// Real UTC time of a DT, or null if it's "floating" (no zone given)
const toUtc = (d: DT): number | null => d.utc ? d.wall : d.tz ? zonedToUtc(d.wall, d.tz) : null;
// Same instant in the wall-clock of another DT's zone (for comparing UNTIL / EXDATE etc.)
function wallIn(d: DT, like: DT): number {
  if (d.allDay || like.allDay) return d.wall;
  const u = toUtc(d);
  if (u == null) return d.wall;
  if (like.utc) return u;
  if (like.tz) return u + tzOffset(u, like.tz);
  return d.wall;
}

export function parseICS(text: string): RawEvent[] {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  const events: RawEvent[] = [];
  let calTz: string | null = null;
  let cur: Prop[] | null = null, skip = 0;
  for (const line of lines) {
    if (!line) continue;
    const up = line.toUpperCase();
    if (up.startsWith('X-WR-TIMEZONE:') && !calTz) calTz = cleanTz(line.slice(14));
    if (up === 'BEGIN:VEVENT') { cur = []; skip = 0; continue; }
    if (!cur) continue;
    if (up === 'END:VEVENT') {
      const ev = buildEvent(cur, calTz);
      if (ev) events.push(ev);
      cur = null; continue;
    }
    if (up.startsWith('BEGIN:')) { skip++; continue; } // VALARM etc.
    if (up.startsWith('END:')) { skip = Math.max(0, skip - 1); continue; }
    if (skip) continue;
    const p = parseLine(line);
    if (p) cur.push(p);
  }
  return events;
}
function buildEvent(props: Prop[], calTz: string | null): RawEvent | null {
  const ev: RawEvent = { uid: '', title: '', status: '', start: null, end: null, duration: null, rrule: null, exdates: [], rdates: [], recurrenceId: null };
  for (const p of props) {
    switch (p.name) {
      case 'UID': ev.uid = p.value.trim(); break;
      case 'SUMMARY': ev.title = unescapeText(p.value); break;
      case 'STATUS': ev.status = p.value.trim().toUpperCase(); break;
      case 'DTSTART': ev.start = parseDT(p.value, p.params, calTz); break;
      case 'DTEND': ev.end = parseDT(p.value, p.params, calTz); break;
      case 'DURATION': ev.duration = parseDuration(p.value); break;
      case 'RECURRENCE-ID': ev.recurrenceId = parseDT(p.value, p.params, calTz); break;
      case 'RRULE': {
        const r: Record<string, string> = {};
        for (const kv of p.value.split(';')) { const [k, v] = kv.split('='); if (k && v) r[k.toUpperCase()] = v.toUpperCase(); }
        ev.rrule = r; break;
      }
      case 'EXDATE': case 'RDATE':
        for (const v of p.value.split(',')) {
          const d = parseDT(v, p.params, calTz);
          if (d) (p.name === 'EXDATE' ? ev.exdates : ev.rdates).push(d);
        }
        break;
    }
  }
  if (!ev.start) return null;
  if (!ev.title) ev.title = 'Busy';
  return ev;
}

// ---------------------------------------------------------------- repeating events
const WD: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
function byDay(s: string | undefined) {
  if (!s) return null;
  return s.split(',').map(x => { const m = x.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/); return m ? { n: m[1] ? +m[1] : 0, wd: WD[m[2]] } : null; })
    .filter(Boolean) as { n: number; wd: number }[];
}
const nums = (s: string | undefined) => s ? s.split(',').map(Number).filter(n => Number.isFinite(n) && n !== 0) : null;
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
// Days (1-based) in a month matching BYDAY rules like "2TU" or "-1FR" or plain "MO"
function monthDaysFor(y: number, m: number, specs: { n: number; wd: number }[]) {
  const dim = daysInMonth(y, m), out: number[] = [];
  for (const { n, wd } of specs) {
    const matches: number[] = [];
    for (let d = 1; d <= dim; d++) if (new Date(Date.UTC(y, m, d)).getUTCDay() === wd) matches.push(d);
    if (n === 0) out.push(...matches);
    else { const d = n > 0 ? matches[n - 1] : matches[matches.length + n]; if (d) out.push(d); }
  }
  return out;
}

// Start times (wall clock, in the event's own zone) of every occurrence up to `until`
export function occurrences(ev: RawEvent, until: number): number[] {
  const start = ev.start!;
  const r = ev.rrule;
  if (!r) return [start.wall];
  const freq = r.FREQ, interval = Math.max(1, parseInt(r.INTERVAL || '1') || 1);
  const count = r.COUNT ? parseInt(r.COUNT) : Infinity;
  const untilDT = r.UNTIL ? parseDT(r.UNTIL) : null;
  let untilWall = untilDT ? wallIn(untilDT, start) : Infinity;
  if (untilDT?.allDay && !start.allDay) untilWall += DAY - 1;
  const s = new Date(start.wall), tod = start.wall - Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate());
  const sy = s.getUTCFullYear(), sm = s.getUTCMonth(), sd = s.getUTCDate();
  const bd = byDay(r.BYDAY), bmd = nums(r.BYMONTHDAY), bm = nums(r.BYMONTH)?.map(x => x - 1) || null;
  const out: number[] = [];
  let n = 0;
  // Returns false once we should stop
  const emit = (t: number) => {
    if (t < start.wall) return true;
    if (t > untilWall || n >= count) return false;
    n++;
    if (t > until) return false;
    out.push(t);
    return true;
  };
  const dayInMonth = (y: number, m: number) => {
    let days: number[];
    if (bd) days = monthDaysFor(y, m, bd);
    else if (bmd) { const dim = daysInMonth(y, m); days = bmd.map(d => d > 0 ? d : dim + d + 1).filter(d => d >= 1 && d <= dim); }
    else days = sd <= daysInMonth(y, m) ? [sd] : [];
    if (bd && bmd) days = days.filter(d => bmd.includes(d));
    return [...new Set(days)].sort((a, b) => a - b);
  };
  const MAX_STEPS = 50000;
  if (freq === 'DAILY') {
    for (let k = 0; k < MAX_STEPS; k++) {
      const t = start.wall + k * interval * DAY, d = new Date(t);
      if (bd && !bd.some(x => x.wd === d.getUTCDay())) { if (t > until) break; continue; }
      if (bm && !bm.includes(d.getUTCMonth())) { if (t > until) break; continue; }
      if (!emit(t)) break;
    }
  } else if (freq === 'WEEKLY') {
    const wkst = WD[r.WKST || 'MO'] ?? 1;
    const days = (bd ? bd.map(x => x.wd) : [s.getUTCDay()]).map(wd => (wd - wkst + 7) % 7).sort((a, b) => a - b);
    const weekStart = Date.UTC(sy, sm, sd) - ((s.getUTCDay() - wkst + 7) % 7) * DAY;
    outer: for (let k = 0; k < MAX_STEPS; k++) {
      const base = weekStart + k * interval * 7 * DAY;
      for (const off of [...new Set(days)]) {
        const t = base + off * DAY + tod;
        if (!emit(t)) break outer;
      }
    }
  } else if (freq === 'MONTHLY') {
    outer: for (let k = 0; k < MAX_STEPS / 10; k++) {
      const y = sy + Math.floor((sm + k * interval) / 12), m = (sm + k * interval) % 12;
      if (bm && !bm.includes(m)) { if (Date.UTC(y, m, 1) > until) break; continue; }
      for (const d of dayInMonth(y, m)) if (!emit(Date.UTC(y, m, d) + tod)) break outer;
      if (Date.UTC(y, m, 1) > until) break;
    }
  } else if (freq === 'YEARLY') {
    outer: for (let k = 0; k < 500; k++) {
      const y = sy + k * interval;
      for (const m of (bm || [sm])) {
        const days = (bd || bmd) ? dayInMonth(y, m) : (sd <= daysInMonth(y, m) ? [sd] : []);
        for (const d of days) if (!emit(Date.UTC(y, m, d) + tod)) break outer;
      }
      if (Date.UTC(y, 0, 1) > until) break;
    }
  } else {
    out.push(start.wall); // HOURLY etc.: just the first one
  }
  return out;
}

// ---------------------------------------------------------------- range query
const pad = (n: number) => String(n).padStart(2, '0');
const isoDate = (ms: number) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const isoWall = (ms: number) => { const d = new Date(ms); return `${isoDate(ms)}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`; };

export type OutEvent = { title: string; allDay?: boolean; start: string; end: string };

export function eventsBetween(text: string, from: string, to: string): OutEvent[] {
  const [fy, fm, fd] = from.split('-').map(Number), [ty, tm, td] = to.split('-').map(Number);
  // A day either side, so time zones never push something out of range; the app trims precisely.
  const lo = Date.UTC(fy, fm - 1, fd) - DAY, hi = Date.UTC(ty, tm - 1, td) + 2 * DAY;
  const raw = parseICS(text).filter(e => e.status !== 'CANCELLED' || e.recurrenceId);
  const key = (d: DT) => String(d.allDay ? d.wall : (toUtc(d) ?? d.wall));
  const overridden = new Map<string, Set<string>>();
  for (const e of raw) if (e.recurrenceId) {
    if (!overridden.has(e.uid)) overridden.set(e.uid, new Set());
    overridden.get(e.uid)!.add(key(e.recurrenceId));
  }
  const out: OutEvent[] = [];
  for (const e of raw) {
    if (e.status === 'CANCELLED') continue; // a cancelled single occurrence just hides that one
    const st = e.start!;
    let dur: number;
    if (e.end) {
      const su = toUtc(st), eu = toUtc(e.end);
      dur = (su != null && eu != null && !st.allDay) ? eu - su : wallIn(e.end, st) - st.wall;
    } else if (e.duration != null) dur = e.duration;
    else dur = st.allDay ? DAY : 0;
    if (dur < 0) dur = 0;
    const skip = new Set([...e.exdates.map(d => key(d)), ...(e.recurrenceId ? [] : [...(overridden.get(e.uid) || [])])]);
    const starts = e.recurrenceId ? [st.wall] : [...occurrences(e, hi), ...e.rdates.map(d => wallIn(d, st))];
    for (const t of starts) {
      if (t >= hi || t + Math.max(dur, 1) <= lo) continue;
      const occ: DT = { ...st, wall: t };
      if (!e.recurrenceId && skip.has(key(occ))) continue;
      if (st.allDay) {
        out.push({ title: e.title, allDay: true, start: isoDate(t), end: isoDate(t + Math.max(DAY, Math.round(dur / DAY) * DAY)) });
      } else {
        const u = toUtc(occ);
        if (u == null) out.push({ title: e.title, start: isoWall(t), end: isoWall(t + dur) });
        else out.push({ title: e.title, start: new Date(u).toISOString(), end: new Date(u + dur).toISOString() });
      }
      if (out.length >= MAX_EVENTS) break;
    }
    if (out.length >= MAX_EVENTS) break;
  }
  return out.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
}

// ---------------------------------------------------------------- fetching
function isBlockedHost(host: string) {
  const h = host.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || h.startsWith('[')) return true; // no raw IPs
  return false;
}
async function fetchCalendar(link: string): Promise<string> {
  let url: URL;
  try { url = new URL(link.trim().replace(/^webcals?:\/\//i, 'https://')); }
  catch { throw new Error("That doesn't look like a calendar link."); }
  for (let hop = 0; hop < 5; hop++) {
    if (!/^https?:$/.test(url.protocol) || isBlockedHost(url.hostname)) throw new Error("That calendar link can't be used.");
    let res: Response;
    try {
      res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'OurKitchen/1.0 (calendar)', 'Accept': 'text/calendar, */*' } });
    } catch { throw new Error("Couldn't reach the calendar."); }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location')!, url); continue;
    }
    if (res.status === 404 || res.status === 410) throw new Error('Calendar not found. Sharing may have been turned off.');
    if (!res.ok) throw new Error(`The calendar couldn't be read (${res.status}).`);
    const reader = res.body?.getReader();
    if (!reader) throw new Error('The calendar was empty.');
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length; chunks.push(value);
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('That calendar is too large.'); }
    }
    const buf = new Uint8Array(size); let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    const text = new TextDecoder().decode(buf);
    if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) throw new Error("That link isn't a calendar.");
    return text;
  }
  throw new Error('Too many redirects.');
}

if (import.meta.main) Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405);

  const { createClient } = await import('npm:@supabase/supabase-js@2');
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!);
  const { data: auth } = await sb.auth.getUser(token);
  if (!auth?.user) return json({ error: 'Please sign in again.' }, 401);

  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'Bad request' }); }
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(body?.from || '') || !dateRe.test(body?.to || '')) return json({ error: 'Bad date range' });
  const cals = (Array.isArray(body?.calendars) ? body.calendars : []).slice(0, 6);
  const results: Record<string, unknown> = {};
  await Promise.all(cals.map(async (c: { id?: string; url?: string }) => {
    const id = String(c?.id || '');
    try { results[id] = { events: eventsBetween(await fetchCalendar(String(c?.url || '')), body.from, body.to) }; }
    catch (e) { results[id] = { error: e instanceof Error ? e.message : 'Something went wrong.' }; }
  }));
  return json({ results });
});
