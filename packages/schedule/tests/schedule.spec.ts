import { describe, expect, it, mock } from 'bun:test';
import 'reflect-metadata';
import { BootError, Controller, Get, Inject, Injectable, Module, Public, createApp, getApplicationContext } from '@elyest/core';
import { Cron, CronExpression, Interval, ScheduleModule, SchedulerRegistry, Timeout } from '../src';

const iso = (date: Date) => date.toISOString();
const next = (expression: string, from: string, timeZone?: string) => iso(CronExpression.parse(expression, { timeZone }).next(new Date(from)));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const silent = () => ({ error: mock(() => {}), warn: mock(() => {}) });

describe('CronExpression syntax', () => {
  const base = '2026-01-01T00:00:00Z';

  it('is strictly after the given instant', () => {
    expect(next('* * * * *', base)).toBe('2026-01-01T00:01:00.000Z');
    expect(next('* * * * *', '2026-01-01T00:00:59.999Z')).toBe('2026-01-01T00:01:00.000Z');
    expect(next('0 0 * * *', base)).toBe('2026-01-02T00:00:00.000Z');
  });

  it('reads lists, ranges and steps', () => {
    expect(next('5,10,15 * * * *', base)).toBe('2026-01-01T00:05:00.000Z');
    expect(next('5,10,15 * * * *', '2026-01-01T00:05:00Z')).toBe('2026-01-01T00:10:00.000Z');
    expect(next('20-25 * * * *', '2026-01-01T00:22:30Z')).toBe('2026-01-01T00:23:00.000Z');
    expect(next('*/15 * * * *', '2026-01-01T00:16:00Z')).toBe('2026-01-01T00:30:00.000Z');
    expect(next('10-30/10 * * * *', base)).toBe('2026-01-01T00:10:00.000Z');
    expect(next('10-30/10 * * * *', '2026-01-01T00:30:00Z')).toBe('2026-01-01T01:10:00.000Z');
    expect(next('5/20 * * * *', '2026-01-01T00:06:00Z')).toBe('2026-01-01T00:25:00.000Z');
    expect(CronExpression.parse('0 */6 * * *').nextRuns(4, new Date(base)).map(iso)).toEqual([
      '2026-01-01T06:00:00.000Z',
      '2026-01-01T12:00:00.000Z',
      '2026-01-01T18:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
    ]);
  });

  it('reads month and day names in any case', () => {
    expect(next('0 0 1 mar *', base)).toBe('2026-03-01T00:00:00.000Z');
    expect(next('0 0 1 JAN-MAR *', '2026-02-01T00:00:00Z')).toBe('2026-03-01T00:00:00.000Z');
    expect(next('0 9 * * Mon', base)).toBe('2026-01-05T09:00:00.000Z');
    expect(next('0 9 * * fri-sat', base)).toBe('2026-01-02T09:00:00.000Z');
  });

  it('treats day-of-week 0 and 7 as Sunday', () => {
    expect(next('0 0 * * 0', base)).toBe('2026-01-04T00:00:00.000Z');
    expect(next('0 0 * * 7', base)).toBe('2026-01-04T00:00:00.000Z');
    expect(next('0 0 * * 5-7', '2026-01-02T00:00:00Z')).toBe('2026-01-03T00:00:00.000Z');
    expect(next('0 0 * * 6,7', '2026-01-03T00:00:00Z')).toBe('2026-01-04T00:00:00.000Z');
  });

  it('matches a day when day-of-month OR day-of-week matches if both are restricted', () => {
    // 2026-01-01 is a Thursday; the 15th is a Thursday too, the 2nd a Friday, the 5th a Monday
    expect(next('0 0 5 * 1', base)).toBe('2026-01-05T00:00:00.000Z');
    expect(CronExpression.parse('0 0 2 * 1').nextRuns(3, new Date(base)).map(iso)).toEqual([
      '2026-01-02T00:00:00.000Z',
      '2026-01-05T00:00:00.000Z',
      '2026-01-12T00:00:00.000Z',
    ]);
  });

  it('uses AND when only one day field is restricted', () => {
    expect(next('0 0 13 * *', base)).toBe('2026-01-13T00:00:00.000Z');
    expect(next('0 0 * * 1', base)).toBe('2026-01-05T00:00:00.000Z');
  });

  it('knows the aliases', () => {
    expect(next('@yearly', base)).toBe('2027-01-01T00:00:00.000Z');
    expect(next('@annually', base)).toBe('2027-01-01T00:00:00.000Z');
    expect(next('@monthly', base)).toBe('2026-02-01T00:00:00.000Z');
    expect(next('@weekly', base)).toBe('2026-01-04T00:00:00.000Z');
    expect(next('@daily', base)).toBe('2026-01-02T00:00:00.000Z');
    expect(next('@midnight', base)).toBe('2026-01-02T00:00:00.000Z');
    expect(next('@hourly', base)).toBe('2026-01-01T01:00:00.000Z');
    expect(next('@HOURLY', base)).toBe('2026-01-01T01:00:00.000Z');
  });

  it('reads a leading seconds field with 6 fields', () => {
    expect(next('*/20 * * * * *', base)).toBe('2026-01-01T00:00:20.000Z');
    expect(next('*/20 * * * * *', '2026-01-01T00:00:40Z')).toBe('2026-01-01T00:01:00.000Z');
    expect(next('30 15 10 * * *', base)).toBe('2026-01-01T10:15:30.000Z');
    expect(next('1,2 * * * * *', '2026-01-01T00:00:02Z')).toBe('2026-01-01T00:01:01.000Z');
  });

  it('finds Feb 29 only in leap years', () => {
    expect(next('0 0 29 2 *', base)).toBe('2028-02-29T00:00:00.000Z');
    expect(next('0 0 29 2 *', '2028-02-29T00:00:00Z')).toBe('2032-02-29T00:00:00.000Z');
    expect(next('0 0 29 feb,mar *', '2026-01-01T00:00:00Z')).toBe('2026-03-29T00:00:00.000Z');
  });

  it('skips months that are too short', () => {
    expect(next('0 0 31 * *', '2026-01-31T00:00:00Z')).toBe('2026-03-31T00:00:00.000Z');
  });

  it('never loops on an expression that cannot fire', () => {
    expect(() => CronExpression.parse('0 0 30 2 *')).toThrow(/day-of-month/);
    expect(() => CronExpression.parse('0 0 31 4,6,9,11 *')).toThrow(TypeError);
  });

  it('gives up after a bounded search when the combination can only fail late', () => {
    // 29 Feb that must also be a Sunday: the next one is in 2060
    const impossible = CronExpression.parse('0 0 29 2 */8');
    expect(() => impossible.next(new Date('2033-01-01T00:00:00Z'))).toThrow(/no run within/);
  });

  it('rejects invalid expressions with the field named', () => {
    const cases: Array<[string, RegExp]> = [
      ['60 * * * *', /minute field is out of range/],
      ['* 24 * * *', /hour field is out of range/],
      ['* * 0 * *', /day-of-month field is out of range/],
      ['* * 32 * *', /day-of-month field is out of range/],
      ['* * * 13 *', /month field is out of range/],
      ['* * * * 8', /day-of-week field is out of range/],
      ['60 * * * * *', /second field is out of range/],
      ['* * * foo *', /month field has an unknown value "foo"/],
      ['* * * * foo', /day-of-week field has an unknown value "foo"/],
      ['*/0 * * * *', /minute field has an invalid step/],
      ['*/x * * * *', /minute field has an invalid step/],
      ['5-1 * * * *', /minute field has a range that goes backwards/],
      ['1-2-3 * * * *', /minute field has an invalid range/],
      ['1,,2 * * * *', /minute field has an empty list item/],
      ['1//2 * * * *', /minute field has more than one step/],
      ['* * * *', /expected 5 or 6 fields, got 4/],
      ['* * * * * * *', /expected 5 or 6 fields, got 7/],
      ['@reboot', /unknown alias/],
      ['', /expected 5 or 6 fields/],
    ];
    for (const [expression, message] of cases) {
      expect(() => CronExpression.parse(expression)).toThrow(TypeError);
      expect(() => CronExpression.parse(expression)).toThrow(message);
    }
    expect(() => CronExpression.parse(42 as unknown as string)).toThrow(TypeError);
  });

  it('rejects an invalid date for next', () => {
    expect(() => CronExpression.parse('* * * * *').next(new Date('nope'))).toThrow(TypeError);
  });
});

describe('CronExpression time zones', () => {
  it('reads fields as UTC by default', () => {
    const cron = CronExpression.parse('0 12 * * *');
    expect(cron.timeZone).toBe('UTC');
    expect(iso(cron.next(new Date('2026-06-01T00:00:00Z')))).toBe('2026-06-01T12:00:00.000Z');
  });

  it('rejects an invalid time zone', () => {
    expect(() => CronExpression.parse('* * * * *', { timeZone: 'Mars/Olympus' })).toThrow(TypeError);
    expect(() => CronExpression.parse('* * * * *', { timeZone: 'Mars/Olympus' })).toThrow(/Mars\/Olympus/);
  });

  it('computes wall-clock times in a zone, with and without DST', () => {
    expect(next('0 9 * * *', '2026-01-15T00:00:00Z', 'America/New_York')).toBe('2026-01-15T14:00:00.000Z');
    expect(next('0 9 * * *', '2026-07-15T00:00:00Z', 'America/New_York')).toBe('2026-07-15T13:00:00.000Z');
    expect(next('0 9 * * *', '2026-01-15T00:00:00Z', 'Europe/Madrid')).toBe('2026-01-15T08:00:00.000Z');
    expect(next('0 9 * * *', '2026-07-15T00:00:00Z', 'Europe/Madrid')).toBe('2026-07-15T07:00:00.000Z');
    expect(next('0 0 * * *', '2026-07-15T00:00:00Z', 'Asia/Kolkata')).toBe('2026-07-15T18:30:00.000Z');
  });

  it('keeps the local hour across the spring-forward change', () => {
    // New York: 2026-03-08 02:00 EST becomes 03:00 EDT
    expect(CronExpression.parse('0 9 * * *', { timeZone: 'America/New_York' }).nextRuns(3, new Date('2026-03-07T00:00:00Z')).map(iso)).toEqual([
      '2026-03-07T14:00:00.000Z',
      '2026-03-08T13:00:00.000Z',
      '2026-03-09T13:00:00.000Z',
    ]);
  });

  it('runs a skipped wall time at the first existing moment after the gap, once', () => {
    const cron = CronExpression.parse('30 2 * * *', { timeZone: 'America/New_York' });
    // 02:30 on 2026-03-08 does not exist; 03:00 EDT is 07:00Z
    expect(iso(cron.next(new Date('2026-03-08T00:00:00Z')))).toBe('2026-03-08T07:00:00.000Z');
    expect(iso(cron.next(new Date('2026-03-08T07:00:00Z')))).toBe('2026-03-09T06:30:00.000Z');
    const every30 = CronExpression.parse('*/30 2-3 * * *', { timeZone: 'America/New_York' });
    expect(every30.nextRuns(3, new Date('2026-03-08T06:30:00Z')).map(iso)).toEqual([
      '2026-03-08T07:00:00.000Z',
      '2026-03-08T07:30:00.000Z',
      '2026-03-09T06:00:00.000Z',
    ]);
  });

  it('runs a repeated wall time once, at its first occurrence', () => {
    // New York: 2026-11-01 02:00 EDT becomes 01:00 EST, so 01:30 happens at 05:30Z and again at 06:30Z
    const cron = CronExpression.parse('30 1 * * *', { timeZone: 'America/New_York' });
    expect(iso(cron.next(new Date('2026-11-01T00:00:00Z')))).toBe('2026-11-01T05:30:00.000Z');
    expect(iso(cron.next(new Date('2026-11-01T05:30:00Z')))).toBe('2026-11-02T06:30:00.000Z');
  });

  it('runs a wildcard-hour expression in both occurrences of the repeated hour', () => {
    const ny = { timeZone: 'America/New_York' };
    expect(CronExpression.parse('0 * * * *', ny).nextRuns(4, new Date('2026-11-01T04:30:00Z')).map(iso)).toEqual([
      '2026-11-01T05:00:00.000Z',
      '2026-11-01T06:00:00.000Z',
      '2026-11-01T07:00:00.000Z',
      '2026-11-01T08:00:00.000Z',
    ]);
    expect(CronExpression.parse('*/30 * * * *', ny).nextRuns(4, new Date('2026-11-01T04:45:00Z')).map(iso)).toEqual([
      '2026-11-01T05:00:00.000Z',
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:00:00.000Z',
      '2026-11-01T06:30:00.000Z',
    ]);
    // Starting inside the second pass of the repeated hour
    expect(CronExpression.parse('*/30 * * * *', ny).nextRuns(3, new Date('2026-11-01T05:40:00Z')).map(iso)).toEqual([
      '2026-11-01T06:00:00.000Z',
      '2026-11-01T06:30:00.000Z',
      '2026-11-01T07:00:00.000Z',
    ]);
    const runs = CronExpression.parse('*/5 * * * *', ny).nextRuns(13, new Date('2026-11-01T05:55:00Z')).map(iso);
    expect(runs[0]).toBe('2026-11-01T06:00:00.000Z');
    expect(runs[11]).toBe('2026-11-01T06:55:00.000Z');
    expect(runs[12]).toBe('2026-11-01T07:00:00.000Z');
  });

  it('runs a restricted-hour expression once in the repeated hour', () => {
    const cron = CronExpression.parse('*/30 1 * * *', { timeZone: 'America/New_York' });
    expect(cron.nextRuns(3, new Date('2026-11-01T04:45:00Z')).map(iso)).toEqual([
      '2026-11-01T05:00:00.000Z',
      '2026-11-01T05:30:00.000Z',
      '2026-11-02T06:00:00.000Z',
    ]);
  });

  it('handles Europe/Madrid changes', () => {
    // 2026-03-29 02:00 CET becomes 03:00 CEST; 2026-10-25 03:00 CEST becomes 02:00 CET
    const cron = CronExpression.parse('30 2 * * *', { timeZone: 'Europe/Madrid' });
    expect(iso(cron.next(new Date('2026-03-29T00:00:00Z')))).toBe('2026-03-29T01:00:00.000Z');
    expect(iso(cron.next(new Date('2026-10-25T00:00:00Z')))).toBe('2026-10-25T00:30:00.000Z');
    expect(iso(cron.next(new Date('2026-10-25T00:30:00Z')))).toBe('2026-10-26T01:30:00.000Z');
  });
});

@Injectable()
class Counter {
  ticks = 0;
  timeouts = 0;
  seenThis: unknown;

  @Interval(20, { name: 'tick' })
  tick() {
    this.ticks++;
    this.seenThis = this;
  }

  @Timeout(10, { name: 'once' })
  once() {
    this.timeouts++;
  }
}

const appWith = (providers: any[], options: Parameters<typeof ScheduleModule.forRoot>[0] = {}, logger = silent()) =>
  createApp({ modules: [ScheduleModule.forRoot({ logger, ...options })], providers, logger });

describe('ScheduleModule', () => {
  it('runs intervals repeatedly and timeouts once, with the provider as this', async () => {
    const app = await appWith([Counter]);
    const counter = getApplicationContext(app).get(Counter);
    await sleep(110);
    expect(counter.ticks).toBeGreaterThanOrEqual(2);
    expect(counter.timeouts).toBe(1);
    expect(counter.seenThis).toBe(counter);
    await getApplicationContext(app).close();
  });

  it('describes jobs through SchedulerRegistry', async () => {
    const app = await appWith([Counter]);
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    expect(registry.list().map((job) => job.name).sort()).toEqual(['once', 'tick']);
    const info = registry.get('tick');
    expect(info).toMatchObject({ name: 'tick', kind: 'interval', running: false, active: true });
    expect(info.nextRun).toBeInstanceOf(Date);
    await sleep(40);
    expect(registry.get('tick').lastRun).toBeInstanceOf(Date);
    expect(registry.get('once')).toMatchObject({ kind: 'timeout', active: false });
    expect(registry.get('once').nextRun).toBeUndefined();
    await getApplicationContext(app).close();
  });

  it('stops every job on close and keeps them stopped', async () => {
    const app = await appWith([Counter]);
    const counter = getApplicationContext(app).get(Counter);
    await sleep(50);
    await getApplicationContext(app).close();
    const frozen = counter.ticks;
    expect(frozen).toBeGreaterThanOrEqual(1);
    await sleep(80);
    expect(counter.ticks).toBe(frozen);
    expect(() => getApplicationContext(app).get(SchedulerRegistry).addInterval('late', 10, () => {})).toThrow(/shutting down/);
  });

  it('waits for a run in progress before shutdown completes', async () => {
    let finished = false;
    @Injectable()
    class Slow {
      @Timeout(5)
      async work() {
        await sleep(40);
        finished = true;
      }
    }
    const app = await appWith([Slow]);
    await sleep(20);
    expect(getApplicationContext(app).get(SchedulerRegistry).get('Slow.work').running).toBe(true);
    await getApplicationContext(app).close();
    expect(finished).toBe(true);
  });

  it('skips a tick while the previous run is in progress and warns with the job name', async () => {
    const logger = silent();
    let starts = 0;
    @Injectable()
    class Slow {
      @Interval(10, { name: 'slow' })
      async work() {
        starts++;
        await sleep(55);
      }
    }
    const app = await appWith([Slow], {}, logger);
    await sleep(45);
    expect(starts).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
    expect((logger.warn.mock.calls as unknown[][])[0]![0]).toContain('"slow"');
    await getApplicationContext(app).close();
  });

  it('logs a failing job with its name and keeps the schedule', async () => {
    const logger = silent();
    let runs = 0;
    @Injectable()
    class Failing {
      @Interval(10, { name: 'flaky' })
      async work() {
        runs++;
        if (runs === 1) throw new Error('boom');
        if (runs === 2) throw 'plain string';
      }

      @Timeout(5, { name: 'sync-fail' })
      syncFail(): void {
        throw new Error('sync boom');
      }
    }
    const app = await appWith([Failing], {}, logger);
    await sleep(60);
    expect(runs).toBeGreaterThanOrEqual(3);
    const messages = (logger.error.mock.calls as unknown[][]).map((call) => String(call[0]));
    expect(messages).toContain('Job "flaky" failed');
    expect(messages).toContain('Job "sync-fail" failed');
    await getApplicationContext(app).close();
  });

  it('rejects createApp on a duplicate name and leaves no timer running', async () => {
    let calls = 0;
    @Injectable()
    class First {
      @Interval(5, { name: 'same' })
      a() {
        calls++;
      }
    }
    @Injectable()
    class Second {
      @Timeout(5, { name: 'same' })
      b() {
        calls++;
      }

      @Interval(5, { name: 'other' })
      c() {
        calls++;
      }
    }
    await expect(appWith([First, Second])).rejects.toBeInstanceOf(BootError);
    await expect(appWith([First, Second])).rejects.toThrow(/"same"/);
    await sleep(40);
    expect(calls).toBe(0);
  });

  it('rejects createApp when a dynamic job already took the name, and stops what was started', async () => {
    let early = 0;
    @Injectable()
    class Early {
      constructor(@Inject(SchedulerRegistry) private readonly registry: SchedulerRegistry) {}

      onModuleInit() {
        this.registry.addInterval('tick', 5, () => {
          early++;
        });
      }
    }
    await expect(appWith([Early, Counter])).rejects.toBeInstanceOf(BootError);
    const after = early;
    await sleep(40);
    expect(early).toBe(after);
  });

  it('ignores decorated methods of controllers', async () => {
    let calls = 0;
    @Controller('/c')
    class Ctl {
      @Public()
      @Get()
      index() {
        return 'ok';
      }

      @Interval(5)
      tick() {
        calls++;
      }
    }
    const app = await createApp({ modules: [ScheduleModule.forRoot({ logger: silent() })], controllers: [Ctl], logger: silent() });
    await sleep(30);
    expect(calls).toBe(0);
    expect(getApplicationContext(app).get(SchedulerRegistry).list()).toEqual([]);
    await getApplicationContext(app).close();
  });

  it('is visible to feature modules when global, and only to importers when not', async () => {
    @Injectable()
    class Needs {
      constructor(readonly registry: SchedulerRegistry) {}
    }
    @Module({ providers: [Needs], exports: [Needs] })
    class Feature {}
    const app = await createApp({ modules: [ScheduleModule.forRoot(), Feature], logger: silent() });
    expect(getApplicationContext(app).get(Needs).registry).toBeInstanceOf(SchedulerRegistry);
    await getApplicationContext(app).close();
    await expect(createApp({ modules: [ScheduleModule.forRoot({ global: false }), Feature], logger: silent() })).rejects.toThrow();
  });

  it('rejects a bad now option', () => {
    expect(() => ScheduleModule.forRoot({ now: 5 as never })).toThrow(TypeError);
  });
});

describe('cron jobs', () => {
  /** A clock that starts at `start` and then moves with real time. */
  const clockFrom = (start: string) => {
    const offset = new Date(start).getTime() - Date.now();
    return () => new Date(Date.now() + offset);
  };

  it('arms the next run and re-arms after each run', async () => {
    let runs = 0;
    @Injectable()
    class Jobs {
      @Cron('0 * * * * *', { name: 'minute' })
      run() {
        runs++;
      }
    }
    // The clock is 30 ms before 00:01:00
    const app = await appWith([Jobs], { now: clockFrom('2026-01-01T00:00:59.970Z') });
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    expect(iso(registry.get('minute').nextRun!)).toBe('2026-01-01T00:01:00.000Z');
    await sleep(80);
    expect(runs).toBe(1);
    expect(iso(registry.get('minute').nextRun!)).toBe('2026-01-01T00:02:00.000Z');
    await getApplicationContext(app).close();
    expect(registry.get('minute').active).toBe(false);
  });

  it('runs on init when asked, and reads the time zone option', async () => {
    let runs = 0;
    @Injectable()
    class Jobs {
      @Cron('0 9 * * *', { name: 'madrid', timeZone: 'Europe/Madrid', runOnInit: true })
      run() {
        runs++;
      }
    }
    const app = await appWith([Jobs], { now: clockFrom('2026-07-15T00:00:00Z') });
    await sleep(10);
    expect(runs).toBe(1);
    expect(iso(getApplicationContext(app).get(SchedulerRegistry).get('madrid').nextRun!)).toBe('2026-07-15T07:00:00.000Z');
    await getApplicationContext(app).close();
  });

  it('chains delays longer than a timer can hold', async () => {
    const app = await appWith([], { now: clockFrom('2026-01-01T00:00:00Z') });
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    let runs = 0;
    registry.addCron('yearly', '@yearly', () => {
      runs++;
    });
    expect(iso(registry.get('yearly').nextRun!)).toBe('2027-01-01T00:00:00.000Z');
    expect(registry.get('yearly').active).toBe(true);
    await getApplicationContext(app).close();
    expect(runs).toBe(0);
  });
});

describe('dynamic jobs', () => {
  it('adds, stops, starts and deletes jobs', async () => {
    const app = await appWith([]);
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    let ticks = 0;
    registry.addInterval('dyn', 15, () => {
      ticks++;
    });
    expect(() => registry.addInterval('dyn', 15, () => {})).toThrow(/"dyn" already exists/);
    await sleep(50);
    expect(ticks).toBeGreaterThanOrEqual(1);

    registry.stop('dyn');
    expect(registry.get('dyn').active).toBe(false);
    const stopped = ticks;
    await sleep(40);
    expect(ticks).toBe(stopped);

    registry.start('dyn');
    registry.start('dyn');
    expect(registry.get('dyn').active).toBe(true);
    await sleep(50);
    expect(ticks).toBeGreaterThan(stopped);

    registry.delete('dyn');
    expect(registry.list()).toEqual([]);
    const deleted = ticks;
    await sleep(40);
    expect(ticks).toBe(deleted);
    await getApplicationContext(app).close();
  });

  it('adds timeouts and crons and restarts a fired timeout', async () => {
    const app = await appWith([]);
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    let fired = 0;
    registry.addTimeout('later', 5, () => {
      fired++;
    });
    registry.addCron('c', '*/5 * * * *', () => {});
    expect(registry.get('c')).toMatchObject({ kind: 'cron', active: true });
    await sleep(30);
    expect(fired).toBe(1);
    registry.start('later');
    await sleep(30);
    expect(fired).toBe(2);
    await getApplicationContext(app).close();
  });

  it('names the job in the error for an unknown name', async () => {
    const app = await appWith([]);
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    for (const call of [() => registry.get('x'), () => registry.stop('x'), () => registry.start('x'), () => registry.delete('x')]) {
      expect(call).toThrow(/"x"/);
    }
    expect(() => registry.addCron('bad', 'nope', () => {})).toThrow(TypeError);
    expect(() => registry.addInterval('bad', 0, () => {})).toThrow(TypeError);
    expect(() => registry.addTimeout('bad', -1, () => {})).toThrow(TypeError);
    expect(registry.list()).toEqual([]);
    await getApplicationContext(app).close();
  });

  it('refuses to start a job during shutdown', async () => {
    const app = await appWith([]);
    const registry = getApplicationContext(app).get(SchedulerRegistry);
    registry.addInterval('x', 10, () => {});
    await getApplicationContext(app).close();
    expect(() => registry.start('x')).toThrow(/shutting down/);
    expect(() => registry.addTimeout('y', 10, () => {})).toThrow(/shutting down/);
  });
});

describe('decorators', () => {
  it('throw at decoration time on bad arguments', () => {
    expect(() => Cron('nope')).toThrow(TypeError);
    expect(() => Cron('* * * * *', { timeZone: 'Nowhere/Land' })).toThrow(TypeError);
    expect(() => Cron('* * * * *', { name: '' })).toThrow(TypeError);
    expect(() => Interval(0)).toThrow(TypeError);
    expect(() => Interval(-5)).toThrow(TypeError);
    expect(() => Interval(1.5)).toThrow(TypeError);
    expect(() => Timeout(Number.NaN)).toThrow(TypeError);
    expect(() => Timeout(2 ** 31)).toThrow(TypeError);
  });

  it('refuse a second decorator of the same kind on one method', () => {
    expect(() => {
      class Twice {
        @Interval(10)
        @Interval(20)
        run() {}
      }
      return Twice;
    }).toThrow(/declared twice/);
  });
});
