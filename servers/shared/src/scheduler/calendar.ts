/** Transport-independent timing. This module never creates, activates or executes a job. */
export type ScheduleTiming =
  | { kind: 'once'; at: string; timeZone: string }
  | { kind: 'interval'; anchorAt: string; intervalSeconds: number; timeZone: string }
  | { kind: 'calendar'; localTime: string; weekdays: number[]; timeZone: string };
export type CatchUpPolicy = 'coalesce' | 'skip';
export interface ScheduleDueWindow {
  fromAt: string;
  scheduledAt: string;
  nextAt: string | null;
  decision: 'admit' | 'skip';
  coalesced: boolean;
  skippedEarlier: boolean;
}
type Parts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};
const formatters = new Map<string, Intl.DateTimeFormat>();
const dayMs = 86400000;
function fail(message: string): never {
  throw new RangeError(message);
}
function clock(value: number) {
  if (
    !Number.isSafeInteger(value) ||
    !Number.isFinite(new Date(value).getTime()) ||
    new Date(value).getUTCFullYear() < 1970 ||
    new Date(value).getUTCFullYear() > 9998
  )
    fail('Use a supported explicit instant between years 1970 and 9998');
  return value;
}
function instant(value: string) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    fail('An instant needs an explicit UTC or numeric offset');
  const fields = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/)!;
  const [year, month, day, hour, minute, second] = fields.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    fail('The instant contains an invalid calendar date or time');
  return clock(Date.parse(value));
}
function formatter(zone: string) {
  if (
    typeof zone !== 'string' ||
    !zone.length ||
    zone.length > 100 ||
    !/^[A-Za-z][A-Za-z0-9_+./-]*$/.test(zone)
  )
    fail('Choose a named IANA timezone');
  let found = formatters.get(zone);
  if (found) return found;
  try {
    found = new Intl.DateTimeFormat('en-US-u-ca-iso8601-nu-latn', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    fail('Choose a supported IANA timezone');
  }
  if (formatters.size >= 64) formatters.delete(formatters.keys().next().value!);
  formatters.set(zone, found!);
  return found!;
}
function parts(at: number, zone: string): Parts {
  const values = Object.fromEntries(
    formatter(zone)
      .formatToParts(at)
      .filter((part) => ['year', 'month', 'day', 'hour', 'minute', 'second'].includes(part.type))
      .map((part) => [part.type, Number(part.value)]),
  );
  return values as Parts;
}
const utc = (p: Parts) => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
const iso = (at: number) => new Date(clock(at)).toISOString();
function day(p: Parts, offset: number) {
  const value = new Date(Date.UTC(p.year, p.month - 1, p.day) + offset * dayMs);
  return { year: value.getUTCFullYear(), month: value.getUTCMonth() + 1, day: value.getUTCDate() };
}
const weekday = (p: { year: number; month: number; day: number }) =>
  ((new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7) + 1;

/** Normalize before persistence/request hashing. Elapsed intervals and local calendar recurrences stay distinct. */
export function normalizeScheduleTiming(value: ScheduleTiming): ScheduleTiming {
  const zone = formatter(value.timeZone).resolvedOptions().timeZone;
  if (value.kind === 'once') return { kind: 'once', at: iso(instant(value.at)), timeZone: zone };
  if (value.kind === 'interval') {
    if (
      !Number.isSafeInteger(value.intervalSeconds) ||
      value.intervalSeconds < 60 ||
      value.intervalSeconds > 366 * 86400
    )
      fail('Intervals must be between one minute and 366 days');
    return {
      kind: 'interval',
      anchorAt: iso(instant(value.anchorAt)),
      intervalSeconds: value.intervalSeconds,
      timeZone: zone,
    };
  }
  if (
    value.kind !== 'calendar' ||
    typeof value.localTime !== 'string' ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.localTime) ||
    !Array.isArray(value.weekdays) ||
    !value.weekdays.length ||
    value.weekdays.length > 7 ||
    value.weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7) ||
    new Set(value.weekdays).size !== value.weekdays.length
  )
    fail('Choose a local HH:mm time and distinct ISO weekdays 1 to 7');
  return {
    kind: 'calendar',
    localTime: value.localTime,
    weekdays: [...value.weekdays].sort((a, b) => a - b),
    timeZone: zone,
  };
}

/** Match actual zone offsets, then round-trip every candidate. Gaps have no match; folds choose the first. */
function localCandidates(
  date: { year: number; month: number; day: number },
  localTime: string,
  zone: string,
) {
  const [hour, minute] = localTime.split(':').map(Number);
  const target = { ...date, hour, minute, second: 0 };
  const nominal = utc(target);
  const offsets = new Set<number>();
  // Both sides of ordinary DST, half-hour shifts and international-date-line transitions are included.
  for (let hours = -48; hours <= 48; hours += 6) {
    const sample = nominal + hours * 3600000;
    offsets.add(utc(parts(sample, zone)) - sample);
  }
  const found: number[] = [];
  for (const offset of offsets) {
    const at = nominal - offset;
    const check = parts(at, zone);
    if (
      Object.keys(target).every((key) => check[key as keyof Parts] === target[key as keyof Parts])
    )
      found.push(at);
  }
  return [...new Set(found)].sort((a, b) => a - b);
}
function localOccurrence(
  date: { year: number; month: number; day: number },
  localTime: string,
  zone: string,
) {
  return localCandidates(date, localTime, zone)[0] ?? null;
}
/** Server-authoritative preview for date/time pickers. A one-time gap is surfaced rather than invented. */
export function resolveScheduleLocalTime(localDate: string, localTime: string, timeZone: string) {
  if (typeof localDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(localDate))
    fail('Choose a local YYYY-MM-DD date');
  const [year, month, date] = localDate.split('-').map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, date));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() + 1 !== month ||
    calendar.getUTCDate() !== date
  )
    fail('Choose a valid local calendar date');
  clock(calendar.getTime());
  const timing = normalizeScheduleTiming({
    kind: 'calendar',
    timeZone,
    localTime,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
  }) as Extract<ScheduleTiming, { kind: 'calendar' }>;
  const candidates = localCandidates({ year, month, day: date }, timing.localTime, timing.timeZone);
  return { at: candidates.length ? iso(candidates[0]) : null, ambiguous: candidates.length > 1 };
}
function calendarAt(
  timing: Extract<ScheduleTiming, { kind: 'calendar' }>,
  at: number,
  direction: 1 | -1,
) {
  const today = parts(at, timing.timeZone);
  for (let distance = 0; distance < 15; distance++) {
    const date = day(today, distance * direction);
    if (!timing.weekdays.includes(weekday(date))) continue;
    const candidate = localOccurrence(date, timing.localTime, timing.timeZone);
    if (candidate !== null && (direction === 1 ? candidate > at : candidate <= at))
      return clock(candidate);
  }
  return fail('No valid calendar occurrence was found within the bounded two-week search');
}
function next(timing: ScheduleTiming, after: number): number | null {
  if (timing.kind === 'once') {
    const at = instant(timing.at);
    return at > after ? at : null;
  }
  if (timing.kind === 'interval') {
    const anchor = instant(timing.anchorAt);
    const span = timing.intervalSeconds * 1000;
    return clock(
      after < anchor ? anchor : anchor + (Math.floor((after - anchor) / span) + 1) * span,
    );
  }
  return calendarAt(timing, after, 1);
}
function previous(timing: ScheduleTiming, at: number): number | null {
  if (timing.kind === 'once') {
    const once = instant(timing.at);
    return once <= at ? once : null;
  }
  if (timing.kind === 'interval') {
    const anchor = instant(timing.anchorAt);
    return at < anchor
      ? null
      : anchor +
          Math.floor((at - anchor) / (timing.intervalSeconds * 1000)) *
            timing.intervalSeconds *
            1000;
  }
  return calendarAt(timing, at, -1);
}
function actualOccurrence(timing: ScheduleTiming, at: number) {
  if (timing.kind === 'once') return at === instant(timing.at);
  if (timing.kind === 'interval') {
    const anchor = instant(timing.anchorAt);
    return at >= anchor && (at - anchor) % (timing.intervalSeconds * 1000) === 0;
  }
  const p = parts(at, timing.timeZone);
  return (
    timing.weekdays.includes(weekday(p)) &&
    localOccurrence(p, timing.localTime, timing.timeZone) === at
  );
}

export function nextScheduleOccurrence(value: ScheduleTiming, after: number) {
  const at = next(normalizeScheduleTiming(value), clock(after));
  return at === null ? null : iso(at);
}
export function scheduleTimingPreview(value: ScheduleTiming, after: number, count = 3) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 10)
    fail('Preview at most ten future occurrences');
  const timing = normalizeScheduleTiming(value);
  const result: string[] = [];
  let cursor = clock(after);
  for (let index = 0; index < count; index++) {
    const at = next(timing, cursor);
    if (at === null) break;
    result.push(iso(at));
    cursor = at;
  }
  return result;
}

/** One decision for an overdue window. Busy/paused admission code must retain its cursor until accepted. */
export function scheduleDueWindow(
  value: ScheduleTiming,
  nextAt: string,
  now: number,
  catchUp: CatchUpPolicy = 'coalesce',
  graceSeconds = 60,
): ScheduleDueWindow | null {
  const timing = normalizeScheduleTiming(value);
  const due = instant(nextAt);
  clock(now);
  if (!actualOccurrence(timing, due))
    fail('The saved cursor is not an occurrence of this schedule');
  if (
    !['coalesce', 'skip'].includes(catchUp) ||
    !Number.isSafeInteger(graceSeconds) ||
    graceSeconds < 0 ||
    graceSeconds > 300
  )
    fail('Choose a supported catch-up policy and grace period');
  if (due > now) return null;
  const latest = previous(timing, now);
  if (latest === null || latest < due) fail('The saved due window no longer matches the schedule');
  const following = next(timing, now);
  return {
    fromAt: iso(due),
    scheduledAt: iso(latest),
    nextAt: following === null ? null : iso(following),
    decision: catchUp === 'coalesce' || now - latest <= graceSeconds * 1000 ? 'admit' : 'skip',
    coalesced: catchUp === 'coalesce' && latest > due,
    skippedEarlier: catchUp === 'skip' && latest > due,
  };
}
