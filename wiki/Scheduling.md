# Scheduling

`@elyest/schedule` runs methods of your providers on a schedule: on a cron expression, every N milliseconds, or once after a delay. You decorate the method, import `ScheduleModule.forRoot()`, and the jobs start when the app has started and stop when it shuts down. Use it for cleanups, report generation, cache refreshes and polling. It runs inside the app process; it does not distribute work between instances.

```sh
bun add @elyest/schedule
```

```ts
import { Injectable, createApp } from '@elyest/core';
import { Cron, Interval, ScheduleModule, Timeout } from '@elyest/schedule';

@Injectable()
class Maintenance {
  @Cron('0 3 * * *')
  async purgeExpiredSessions() {
    // every day at 03:00 UTC
  }

  @Interval(30_000)
  async refreshRates() {
    // every 30 seconds
  }

  @Timeout(5_000)
  warmCaches() {
    // once, 5 seconds after the app has started
  }
}

const app = await createApp({ modules: [ScheduleModule.forRoot()], providers: [Maintenance] });
```

The decorated class must be a provider (declared in a module's `providers`, or in the `providers` option of `createApp`). Decorated methods on controllers are ignored. Each job is called with `this` bound to its provider instance.

## Cron syntax

`CronExpression` parses five fields, or six when you add a leading seconds field:

```
┌──────────── second (0-59, optional)
│ ┌────────── minute (0-59)
│ │ ┌──────── hour (0-23)
│ │ │ ┌────── day of month (1-31)
│ │ │ │ ┌──── month (1-12 or JAN-DEC)
│ │ │ │ │ ┌── day of week (0-7 or SUN-SAT; 0 and 7 are Sunday)
* * * * * *
```

| Syntax | Meaning | Example |
| --- | --- | --- |
| `*` | Every value | `* * * * *` runs every minute |
| `a,b` | A list | `0 8,20 * * *` runs at 08:00 and 20:00 |
| `a-b` | A range, both ends included | `0 9-17 * * *` runs hourly from 09:00 to 17:00 |
| `*/n` | Every n-th value | `*/15 * * * *` runs every 15 minutes |
| `a-b/n` | Every n-th value inside a range | `0 8-18/2 * * *` runs every 2 hours from 08:00 |
| `a/n` | Every n-th value from `a` to the end | `5/20 * * * *` runs at minute 5, 25 and 45 |
| Names | `JAN`-`DEC`, `SUN`-`SAT`, in any case | `0 9 * * mon-fri` |
| Seconds | A sixth, leading field | `*/10 * * * * *` runs every 10 seconds |

| Alias | Same as |
| --- | --- |
| `@yearly`, `@annually` | `0 0 1 1 *` |
| `@monthly` | `0 0 1 * *` |
| `@weekly` | `0 0 * * 0` |
| `@daily`, `@midnight` | `0 0 * * *` |
| `@hourly` | `0 * * * *` |

When you restrict both the day of month and the day of week, a day matches when either does: `0 0 13 * 5` runs on the 13th and on every Friday. When only one of them is restricted, only that one counts. A field that starts with `*` is not a restriction.

An expression that can never fire, such as `0 0 30 2 *` (30 February), throws when it is parsed.

## Time zones

Cron times are UTC unless you give a `timeZone`. `0 9 * * *` means 09:00 UTC, not 09:00 on the server's clock. The machine's own time zone is never used, so a job fires at the same moment on every host.

```ts
@Cron('0 9 * * mon-fri', { timeZone: 'Europe/Madrid' })
async sendDigest() {}
```

The time zone is an IANA name. An unknown name throws a `TypeError` when the decorator is applied.

With a time zone, the fields are wall-clock time in that zone:

- A wall time that does not exist (the clock jumps forward) runs once, at the first moment after the gap. `30 2 * * *` in `America/New_York` runs at 03:00 on 2026-03-08.
- A wall time that happens twice (the clock jumps back) follows the hour field. When the hour field starts with `*` (`0 * * * *`, `*/30 * * * *`, `* */2 * * *`), the job runs in both occurrences of the repeated hour, like any other hour of real time: `0 * * * *` in `America/New_York` runs at 05:00Z, 06:00Z and 07:00Z on 2026-11-01. When the hour is restricted (`30 1 * * *`), the job runs once, at the first occurrence.

## Computing next runs

`CronExpression` works on its own, without the module:

```ts
import { CronExpression } from '@elyest/schedule';

const cron = CronExpression.parse('0 9 * * mon', { timeZone: 'Europe/Madrid' });
cron.next(new Date());          // the first run strictly after now
cron.nextRuns(3, new Date());   // the next three
```

`next(from)` throws an `Error` if nothing matches within 8 years.

## Intervals and timeouts

`@Interval(ms)` runs the method every `ms` milliseconds, the first time `ms` after the app starts. `@Timeout(ms)` runs it once, `ms` after the app starts. `ms` is a whole number from 1 to 2147483647 (about 24.8 days); use a cron expression for longer waits.

Timers do not keep the process alive: a script whose only remaining work is a timer exits.

To run a cron job once right at startup as well, pass `runOnInit`:

```ts
@Cron('0 * * * *', { runOnInit: true })
async syncCatalogue() {}
```

## Job names

Every job has a name, unique in the app. The default is `ClassName.methodName`; pass `name` to choose it. You need the name for `SchedulerRegistry` and it appears in log messages.

```ts
@Interval(10_000, { name: 'rates' })
async refreshRates() {}
```

A method can carry one `@Cron`, one `@Interval` and one `@Timeout`, but not two of the same kind.

## Overlap and errors

If a run is still in progress when the next one is due, the new run is skipped and a warning with the job name is logged. Runs of one job never overlap.

If a job throws or its promise rejects, the error is logged with the job name and the job keeps its schedule. A failing job never causes an unhandled rejection.

Messages go to the `logger` option (any object with `error` and `warn`), which defaults to `console`.

## Shutdown

When the app shuts down, `onModuleDestroy` stops every timer, so no new run starts, and `beforeApplicationShutdown` waits for the runs in progress. This also happens after a failed boot. See [Lifecycle Hooks](Lifecycle-Hooks) for the order of the hooks. Adding or starting a job once shutdown has begun throws.

## SchedulerRegistry

Inject `SchedulerRegistry` to add jobs at runtime and to inspect or control any job, decorated or not.

```ts
import { Injectable } from '@elyest/core';
import { SchedulerRegistry } from '@elyest/schedule';

@Injectable()
class Reports {
  constructor(private readonly scheduler: SchedulerRegistry) {}

  enableNightly() {
    this.scheduler.addCron('nightly-report', '0 2 * * *', () => this.build(), { timeZone: 'Europe/Madrid' });
  }

  disableNightly() {
    this.scheduler.delete('nightly-report');
  }

  private build() {}
}
```

| Method | Description |
| --- | --- |
| `addCron(name, expression, fn, { timeZone? })` | Adds and starts a cron job. |
| `addInterval(name, ms, fn)` | Adds and starts an interval job. |
| `addTimeout(name, ms, fn)` | Adds and starts a job that runs once. |
| `get(name)` | A `JobInfo` snapshot: `{ name, kind, running, active, nextRun?, lastRun? }`. `kind` is `'cron'`, `'interval'` or `'timeout'`. |
| `list()` | A `JobInfo` for every job. |
| `stop(name)` | Stops the timer. A run in progress is not interrupted. |
| `start(name)` | Starts a stopped job again. A timeout that has fired runs once more, a full delay from now. |
| `delete(name)` | Stops the job and removes it; the name can be reused. |

`get`, `stop`, `start` and `delete` throw an `Error` naming the job when it does not exist.

## Options

`ScheduleModule.forRoot(options)`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `global` | `boolean` | `true` | Make `SchedulerRegistry` injectable in every module. With `false`, only modules that import the dynamic module see it. |
| `now` | `() => Date` | `() => new Date()` | The clock the schedule reads. For tests; it must advance like real time. |
| `logger` | `{ error, warn }` | `console` | Where skipped runs and job failures are logged. |

`@Cron(expression, options)` and `addCron`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | `string` | `Class.method` | The job's name. Decorator only. |
| `timeZone` | `string` | `'UTC'` | The IANA time zone the fields are read in. |
| `runOnInit` | `boolean` | `false` | Also run once when the app has started. Decorator only. |

`@Interval(ms, { name? })` and `@Timeout(ms, { name? })` take the delay and an optional name.

## Errors and boot checks

- `@Cron` with an invalid expression or time zone, and `@Interval` or `@Timeout` with a delay that is not a whole number from 1 to 2147483647, throw a `TypeError` when the class is defined. The message names the bad field.
- Two jobs with the same name make `createApp` reject with a `BootError` before any job starts. Names added with `SchedulerRegistry` follow the same rule and throw an `Error`.
- A job that fails at run time is logged, never thrown. See [Overlap and errors](#overlap-and-errors).
- Injecting `SchedulerRegistry` without `ScheduleModule.forRoot()` is a normal missing-provider error at boot. See [Modules](Modules).
