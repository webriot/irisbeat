// SPDX-License-Identifier: AGPL-3.0-only
export type Schedule = { scheduleMode?: 'interval' | 'calendar'; cron?: string; timezone?: string };
const DAY = 86_400_000;
const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

type ZonedInstant = {
  epochMilliseconds: number;
  offsetNanoseconds: number;
  getTimeZoneTransition(direction: "next"): ZonedInstant | null;
};
type TemporalRuntime = {
  Instant: { fromEpochMilliseconds(at: number): { toZonedDateTimeISO(zone: string): ZonedInstant } };
  ZonedDateTime?: { prototype: ZonedInstant };
};

function temporalOffsets(zone: string) {
  // Hosted consumers and local harnesses may predate the Workers Temporal flag.
  const temporal = (globalThis as { Temporal?: TemporalRuntime }).Temporal;
  if (typeof temporal?.ZonedDateTime?.prototype.getTimeZoneTransition !== "function") return;
  const inZone = (at: number) => temporal.Instant.fromEpochMilliseconds(at).toZonedDateTimeISO(zone);
  let from = Infinity;
  let until = Infinity;
  let offset = 0;
  return {
    offsetAt(at: number) {
      if (at < from || at >= until) {
        const current = inZone(at);
        from = at;
        until = current.getTimeZoneTransition("next")?.epochMilliseconds ?? Infinity;
        offset = current.offsetNanoseconds / 1_000_000;
      }
      return offset;
    },
    nextTransition(at: number) {
      const next = inZone(at).getTimeZoneTransition("next");
      return next && Math.ceil(next.epochMilliseconds / 60_000) * 60_000;
    },
  };
}

function field(source: string, min: number, max: number) {
  const values = new Set<number>();
  for (const part of source.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error('Use numeric five-field cron with wildcards, lists, ranges and steps');
    const step = match[2] === undefined ? 1 : Number(match[2]);
    const range = match[1] === '*' ? [min, max] : match[1].split('-').map(Number);
    const start = range[0];
    const end = range[1] ?? (match[2] === undefined ? start : max);
    if (start < min || end > max || start > end || !Number.isSafeInteger(step) || step < 1 || step > max - min + 1)
      throw new Error('Cron field is out of range');
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

export function nextOccurrence(schedule: Schedule, after: number) {
  return calendar(schedule.cron, schedule.timezone).next(after)[0];
}

export function calendar(cron: unknown, timezone: unknown = 'UTC') {
  if (typeof cron !== 'string' || cron.length > 256 || typeof timezone !== 'string' || timezone.length > 100 || /^[+-]/.test(timezone))
    throw new Error('Enter a cron expression and a named timezone');
  const sources = cron.trim().split(/\s+/);
  if (sources.length !== 5) throw new Error('Use five cron fields: minute hour day-of-month month day-of-week');
  const fields = sources.map((source, i) => field(source, bounds[i][0], bounds[i][1]));
  fields[4] = [...new Set(fields[4].map(value => value % 7))];
  const formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', timeZoneName: 'longOffset' });
  const zoneOffset = (at: number) => {
    const name = formatter.formatToParts(at).find(part => part.type === 'timeZoneName')!.value;
    const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name);
    if (name === 'GMT') return 0;
    if (!match) throw new Error('Unsupported timezone offset');
    return (match[1] === '+' ? 1 : -1) * (Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0)) * 1000;
  };
  const local = (at: number) => Math.floor(at / 1000) * 1000 + zoneOffset(at);
  const dayOr = !sources[2].includes('*') && !sources[4].includes('*');
  const matchesDay = (date: Date) => {
    if (!fields[3].includes(date.getUTCMonth() + 1)) return false;
    const dom = fields[2].includes(date.getUTCDate());
    const dow = fields[4].includes(date.getUTCDay());
    return dayOr ? dom || dow : dom && dow;
  };
  // A Gregorian cycle covers every month/date/weekday combination, including wildcard steps.
  let possible = false;
  for (let day = Date.UTC(2000, 0, 1); day < Date.UTC(2400, 0, 1); day += DAY) {
    if (matchesDay(new Date(day))) { possible = true; break; }
  }
  if (!possible) throw new Error('Cron expression has no possible calendar date');
  const next = (after: number, count = 1) => {
    const result: number[] = [];
    const localAfter = local(after);
    const start = Math.floor(localAfter / DAY) * DAY;
    // Wildcard day steps can filter leap days by weekday; search a full Gregorian cycle per occurrence.
    for (let day = start; day <= start + count * 400 * 366 * DAY; day += DAY) {
      if (!matchesDay(new Date(day))) continue;
      const offsets = new Set([-2, -1, 0, 1, 2].map(delta => zoneOffset(day + delta * DAY + DAY / 2)));
      for (const hour of fields[1]) for (const minute of fields[0]) {
        const wall = day + (hour * 60 + minute) * 60_000;
        if (day === start && wall <= localAfter) continue;
        const instants = [...offsets].map(offset => wall - offset).filter(at => local(at) === wall);
        // No instant means a spring gap. The earliest instant alone owns a repeated wall time.
        const at = Math.min(...instants);
        if (Number.isFinite(at) && at > after) {
          result.push(at);
          if (result.length === count) return result;
        }
      }
    }
    throw new Error('No future calendar occurrence');
  };
  function* gapSteps(seconds: number, after: number, inclusiveMinimum = false): Generator<void, boolean> {
    // Future cron instants are minute-aligned.
    if (seconds < 60 || (inclusiveMinimum && seconds === 60)) return true;
    const zone = formatter.resolvedOptions().timeZone;
    const native = temporalOffsets(zone);
    const offsetForGap = native?.offsetAt ?? zoneOffset;
    const limit = seconds * 1000;
    const tooClose = (gap: number) => inclusiveMinimum ? gap < limit : gap <= limit;
    const minutes = fields[1].flatMap(hour => fields[0].map(minute => hour * 60 + minute));
    const insideGap = Math.min(...minutes.slice(1).map((minute, i) => (minute - minutes[i]) * 60_000));
    const start = Math.floor(local(after) / DAY) * DAY;
    const fixedUTC = zone === 'UTC';
    const offsets = new Map<number, number>();
    const offsetAt = (day: number) => {
      if (!offsets.has(day)) {
        const sample = day + DAY / 2;
        offsets.set(day, offsetForGap(sample));
      }
      return offsets.get(day)!;
    };
    // Prefix counts let each valid wall-time range check all its internal gaps in O(1).
    const close = [0];
    for (let i = 1; i < minutes.length; i++) close.push(close[i - 1] + Number(tooClose((minutes[i] - minutes[i - 1]) * 60_000)));
    const lower = (minute: number) => {
      let lo = 0, hi = minutes.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (minutes[mid] < minute) lo = mid + 1; else hi = mid;
      }
      return lo;
    };
    const transitions = new Map<number, number>();
    const transitionAt = (day: number) => {
      if (!transitions.has(day)) {
        let lo = day + DAY / 2, hi = lo + DAY;
        const exact = native?.nextTransition(lo);
        if (exact && exact <= hi) {
          transitions.set(day, exact);
          return exact;
        }
        const offset = offsetAt(day);
        // Find the exact changed minute between adjacent daily offset observations.
        while (hi - lo > 60_000) {
          const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
          if (offsetForGap(mid) === offset) lo = mid; else hi = mid;
        }
        transitions.set(day, hi);
      }
      return transitions.get(day)!;
    };
    let previous: number | undefined;
    // Keep every date in the full horizon; offset and transition caches cover only nearby days.
    for (let day = start; day <= start + 400 * 366 * DAY; day += DAY) {
      if ((day - start) % (512 * DAY) === 0) yield;
      if (!matchesDay(new Date(day))) continue;
      const candidates = fixedUTC ? [0] : [...new Set([-2, -1, 0, 1, 2].map(delta => offsetAt(day + delta * DAY)))];
      let first: number;
      let last: number;
      if (candidates.length === 1) {
        if (tooClose(insideGap)) return false;
        first = day + minutes[0] * 60_000 - candidates[0];
        last = day + minutes[minutes.length - 1] * 60_000 - candidates[0];
      } else {
        first = Infinity; last = Infinity;
        let wallEnd = day;
        let from = day - 2 * DAY + DAY / 2;
        // Map UTC offset runs to wall-time ranges. Trim repeated wall times so only
        // their first occurrence remains; spring gaps have no range at all.
        for (let sample = day - 2 * DAY; sample < day + 2 * DAY; sample += DAY) {
          const offset = offsetAt(sample);
          const changed = offset !== offsetAt(sample + DAY);
          const boundary = changed ? transitionAt(sample) : sample + 1.5 * DAY;
          const ranges = changed
            ? [[from, boundary, offset], [boundary, sample + 1.5 * DAY, offsetAt(sample + DAY)]]
            : [[from, boundary, offset]];
          for (const [begin, end, delta] of ranges) {
            const left = Math.max(day, wallEnd, begin + delta);
            const right = Math.min(day + DAY, end + delta);
            if (left >= right) continue;
            wallEnd = right;
            const lo = lower((left - day) / 60_000), hi = lower((right - day) / 60_000);
            if (lo === hi) continue;
            if (close[hi - 1] !== close[lo]) return false;
            const at = day + minutes[lo] * 60_000 - delta;
            if (Number.isFinite(last) && tooClose(at - last)) return false;
            if (!Number.isFinite(first)) first = at;
            last = day + minutes[hi - 1] * 60_000 - delta;
          }
          from = sample + 1.5 * DAY;
        }
        if (!Number.isFinite(first)) continue;
      }
      if (previous !== undefined && tooClose(first - previous)) return false;
      previous = last;
      for (const cached of offsets.keys()) if (cached < day - 2 * DAY) offsets.delete(cached);
      for (const cached of transitions.keys()) if (cached < day - 2 * DAY) transitions.delete(cached);
    }
    return true;
  };
  const acceptsGrace = (seconds: number, after: number) => {
    const steps = gapSteps(seconds, after);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  };
  const acceptsGapAsync = async (seconds: number, after: number, inclusiveMinimum: boolean) => {
    const steps = gapSteps(seconds, after, inclusiveMinimum);
    let step = steps.next();
    while (!step.done) {
      await scheduler.wait(0);
      step = steps.next();
    }
    return step.value;
  };
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const list = (index: number) => fields[index].join(', ');
  const time = fields[0].length === 1 && fields[1].length === 1
    ? `At ${String(fields[1][0]).padStart(2, '0')}:${String(fields[0][0]).padStart(2, '0')}`
    : `${sources[0] === '*' ? 'Every minute' : 'At minutes ' + list(0)}; ${sources[1] === '*' ? 'every hour' : 'hours ' + list(1)}`;
  const dom = 'day-of-month ' + list(2);
  const dow = fields[4].map(value => names[value]).join(', ');
  const allDom = fields[2].length === 31;
  const allDow = fields[4].length === 7;
  const days = dayOr ? dom + ' OR ' + dow
    : allDom && allDow ? 'every day' : allDom ? dow : allDow ? dom : dom + ' AND ' + dow;
  return {
    cron: sources.join(' '), timezone, next, acceptsGrace,
    acceptsGraceAsync: (seconds: number, after: number) => acceptsGapAsync(seconds, after, false),
    acceptsMinimumGap: (seconds: number, after: number) => acceptsGapAsync(seconds, after, true),
    explanation: `${time}; ${days}; ${sources[3] === '*' ? 'every month' : 'months ' + list(3)} (${timezone}).`,
  };
}
