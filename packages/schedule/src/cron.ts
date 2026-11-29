/** Options of `CronExpression.parse`. */
export interface CronParseOptions {
  /** An IANA time zone such as `'Europe/Madrid'`. Default `'UTC'`: without it, every field is read as UTC time. */
  timeZone?: string;
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  /** The number the first name stands for. */
  base?: number;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const;
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;

const SECOND: FieldSpec = { name: 'second', min: 0, max: 59 };
const MINUTE: FieldSpec = { name: 'minute', min: 0, max: 59 };
const HOUR: FieldSpec = { name: 'hour', min: 0, max: 23 };
const DAY_OF_MONTH: FieldSpec = { name: 'day-of-month', min: 1, max: 31 };
const MONTH: FieldSpec = { name: 'month', min: 1, max: 12, names: MONTHS, base: 1 };
// 7 is accepted as a second spelling of Sunday and folded into 0
const DAY_OF_WEEK: FieldSpec = { name: 'day-of-week', min: 0, max: 7, names: DAYS, base: 0 };

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const SEARCH_YEARS = 8;

const fail = (expression: string, field: string, reason: string): never => {
  throw new TypeError(`Invalid cron expression "${expression}": ${field} field ${reason}`);
};

function parseValue(text: string, spec: FieldSpec, expression: string): number {
  if (/^\d+$/.test(text)) return Number(text);
  const index = spec.names?.indexOf(text.toUpperCase()) ?? -1;
  if (index >= 0) return (spec.base ?? 0) + index;
  return fail(expression, spec.name, `has an unknown value "${text}"`);
}

/** Expands one field into the set of values it allows. */
function parseField(text: string, spec: FieldSpec, expression: string): Set<number> {
  const values = new Set<number>();
  if (text === '') fail(expression, spec.name, 'is empty');
  for (const part of text.split(',')) {
    if (part === '') fail(expression, spec.name, `has an empty list item in "${text}"`);
    const [range = '', step, ...extra] = part.split('/');
    if (extra.length) fail(expression, spec.name, `has more than one step in "${part}"`);
    let stepSize = 1;
    if (step !== undefined) {
      if (!/^\d+$/.test(step) || Number(step) < 1) fail(expression, spec.name, `has an invalid step "${step}"`);
      stepSize = Number(step);
    }
    let from: number;
    let to: number;
    if (range === '*') {
      from = spec.min;
      to = spec === DAY_OF_WEEK ? 6 : spec.max;
    } else if (range.includes('-')) {
      const bounds = range.split('-');
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) fail(expression, spec.name, `has an invalid range "${range}"`);
      from = parseValue(bounds[0]!, spec, expression);
      to = parseValue(bounds[1]!, spec, expression);
      if (from > to) fail(expression, spec.name, `has a range that goes backwards: "${range}"`);
    } else {
      from = parseValue(range, spec, expression);
      to = step === undefined ? from : spec.max;
    }
    if (from < spec.min || to > spec.max) fail(expression, spec.name, `is out of range ${spec.min}-${spec.max} in "${part}"`);
    for (let value = from; value <= to; value += stepSize) values.add(spec === DAY_OF_WEEK && value === 7 ? 0 : value);
  }
  return values;
}

const toFlags = (values: Set<number>, size: number): boolean[] => Array.from({ length: size }, (_, index) => values.has(index));

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      throw new TypeError(`Invalid time zone "${timeZone}": use an IANA name such as "UTC" or "Europe/Madrid"`);
    }
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * A parsed cron expression that computes its next run times. Fields are `[second] minute hour day-of-month month day-of-week`;
 * times are UTC unless you give a `timeZone`.
 */
export class CronExpression {
  private readonly seconds: boolean[];
  private readonly minutes: boolean[];
  private readonly hours: boolean[];
  private readonly daysOfMonth: boolean[];
  private readonly months: boolean[];
  private readonly daysOfWeek: boolean[];
  private readonly restrictBoth: boolean;
  private readonly hourWild: boolean;
  private readonly formatter?: Intl.DateTimeFormat;

  private constructor(
    /** The expression as written. */
    readonly expression: string,
    /** The time zone the fields are read in. */
    readonly timeZone: string,
    fields: string[],
  ) {
    const [sec, min, hour, dom, month, dow] = fields.length === 6 ? fields : ['0', ...fields];
    this.seconds = toFlags(parseField(sec!, SECOND, expression), 60);
    this.minutes = toFlags(parseField(min!, MINUTE, expression), 60);
    this.hours = toFlags(parseField(hour!, HOUR, expression), 24);
    const domValues = parseField(dom!, DAY_OF_MONTH, expression);
    this.daysOfMonth = toFlags(domValues, 32);
    const monthValues = parseField(month!, MONTH, expression);
    this.months = toFlags(monthValues, 13);
    this.daysOfWeek = toFlags(parseField(dow!, DAY_OF_WEEK, expression), 7);
    // Both day fields restricted: a day matches when either does. A field starting with '*' is not a restriction.
    const domRestricted = !dom!.startsWith('*');
    this.hourWild = hour!.startsWith('*');
    this.restrictBoth = domRestricted && !dow!.startsWith('*');
    if (domRestricted && !this.restrictBoth) {
      const possible = [...monthValues].some((m) => [...domValues].some((d) => d <= DAYS_IN_MONTH[m - 1]!));
      if (!possible) fail(expression, 'day-of-month', 'never matches any of the selected months');
    }
    if (timeZone !== 'UTC') this.formatter = formatterFor(timeZone);
  }

  /**
   * Parses `expression`: 5 fields (`minute hour day-of-month month day-of-week`), 6 fields (a leading `second`) or an alias
   * (`@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`, `@midnight`, `@hourly`). Throws a `TypeError` that names the bad field,
   * or the bad time zone.
   */
  static parse(expression: string, options: CronParseOptions = {}): CronExpression {
    if (typeof expression !== 'string') throw new TypeError('A cron expression must be a string');
    const timeZone = options.timeZone ?? 'UTC';
    formatterFor(timeZone);
    const trimmed = expression.trim();
    const resolved = trimmed.startsWith('@') ? ALIASES[trimmed.toLowerCase()] : trimmed;
    if (resolved === undefined) throw new TypeError(`Invalid cron expression "${expression}": unknown alias`);
    const fields = resolved.split(/\s+/);
    if (fields.length !== 5 && fields.length !== 6) {
      throw new TypeError(`Invalid cron expression "${expression}": expected 5 or 6 fields, got ${fields.length}`);
    }
    return new CronExpression(expression, timeZone, fields);
  }

  /**
   * The first run strictly after `from`. In a time zone, a wall time skipped by a spring-forward change runs at the first
   * existing moment after the gap, and a wall time repeated by a fall-back change runs in both occurrences when the hour field starts with `*`, and once, at its first occurrence, otherwise.
   * Throws an `Error` if nothing matches within 8 years.
   */
  next(from: Date): Date {
    const fromMs = from.getTime();
    if (Number.isNaN(fromMs)) throw new TypeError('next(from) needs a valid Date');
    if (!this.formatter) return new Date(this.nextWall(fromMs));
    // Near a clock change, earlier wall times can still have a second occurrence ahead of `from`
    const hour2 = 2 * 3_600_000;
    const here = this.offsetAt(fromMs);
    const back = here === this.offsetAt(fromMs - hour2) && here === this.offsetAt(fromMs + hour2) ? 0 : hour2;
    let cursor = this.wallOf(fromMs) - back;
    let best = Infinity;
    for (;;) {
      const wall = this.nextWall(cursor);
      const instants = this.instantsOf(wall);
      const found = this.hourWild ? instants.find((instant) => instant > fromMs) : instants[0]! > fromMs ? instants[0] : undefined;
      if (found !== undefined) best = Math.min(best, found);
      if (instants[0]! > fromMs) return new Date(best);
      cursor = wall;
    }
  }

  /** The next `count` runs after `from`. */
  nextRuns(count: number, from: Date): Date[] {
    const runs: Date[] = [];
    let cursor = from;
    for (let i = 0; i < count; i++) {
      cursor = this.next(cursor);
      runs.push(cursor);
    }
    return runs;
  }

  private dayMatches(year: number, month: number, day: number): boolean {
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const byMonthDay = this.daysOfMonth[day]!;
    const byWeekday = this.daysOfWeek[weekday]!;
    return this.restrictBoth ? byMonthDay || byWeekday : byMonthDay && byWeekday;
  }

  /** The first matching wall-clock time strictly after `afterMs`; wall times are carried as UTC milliseconds. */
  private nextWall(afterMs: number): number {
    let t = Math.floor(afterMs / 1000) * 1000 + 1000;
    const lastYear = new Date(t).getUTCFullYear() + SEARCH_YEARS;
    for (;;) {
      const d = new Date(t);
      const y = d.getUTCFullYear();
      if (y > lastYear) throw new Error(`Cron expression "${this.expression}" has no run within ${SEARCH_YEARS} years`);
      const mo = d.getUTCMonth() + 1;
      const day = d.getUTCDate();
      const h = d.getUTCHours();
      const mi = d.getUTCMinutes();
      const s = d.getUTCSeconds();
      if (!this.months[mo]) t = Date.UTC(y, mo, 1);
      else if (!this.dayMatches(y, mo, day)) t = Date.UTC(y, mo - 1, day + 1);
      else if (!this.hours[h]) t = Date.UTC(y, mo - 1, day, h + 1);
      else if (!this.minutes[mi]) t = Date.UTC(y, mo - 1, day, h, mi + 1);
      else if (!this.seconds[s]) t = Date.UTC(y, mo - 1, day, h, mi, s + 1);
      else return t;
    }
  }

  /** The wall-clock reading of an instant in the time zone, as UTC milliseconds (whole seconds). */
  private wallOf(instantMs: number): number {
    const parts: Record<string, number> = {};
    for (const part of this.formatter!.formatToParts(new Date(Math.floor(instantMs / 1000) * 1000))) {
      if (part.type !== 'literal') parts[part.type] = Number(part.value);
    }
    return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour! % 24, parts.minute!, parts.second!);
  }

  private offsetAt(instantMs: number): number {
    return this.wallOf(instantMs) - Math.floor(instantMs / 1000) * 1000;
  }

  /** The instants of a wall-clock time, earliest first: two when it happens twice, the end of the gap when it never happens. */
  private instantsOf(wall: number): number[] {
    const day = 86_400_000;
    const before = this.offsetAt(wall - day);
    const after = this.offsetAt(wall + day);
    const candidates = [...new Set([wall - before, wall - after])].filter((instant) => this.wallOf(instant) === wall).sort((a, b) => a - b);
    if (candidates.length) return candidates;
    // The wall time falls in a gap: find the first second that already has the new offset
    let low = wall - after;
    let high = wall - before;
    if (low > high) [low, high] = [high, low];
    while (high - low > 1000) {
      const mid = Math.floor((low + high) / 2000) * 1000;
      if (this.offsetAt(mid) === after) high = mid;
      else low = mid;
    }
    return [high];
  }
}
