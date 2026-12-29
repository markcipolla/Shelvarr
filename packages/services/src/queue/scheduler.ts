/**
 * Recurring jobs.
 *
 * Modelled on Kapowarr's `task_intervals` (GPL-3.0,
 * `backend/features/tasks.py`) — see NOTICE.md — but the claim is done in the
 * database rather than in a process-local singleton. Next.js can run several
 * server processes against one SQLite file, and an in-memory guard would let
 * each of them fire the same sweep.
 */

import { execute, getDb, query, queryOne } from '@shelvarr/db';

import { storedFlag } from '../server-settings/stored';
import { createLogger } from '../utils/logger';
import { enqueueTask, type TaskType } from './index';

const log = createLogger('scheduler');

const HOUR = 3600;

/**
 * Which settings tab a job belongs to. `system` jobs keep the library running
 * rather than managing content, so no tab lists them.
 */
export type ScheduleCategory = 'books' | 'comics' | 'system';

export interface ScheduleDefinition {
  name: string;
  taskType: TaskType;
  intervalSeconds: number;
  /** Shown in the settings UI. */
  description: string;
  /** The settings tab this job is listed under. */
  category: ScheduleCategory;
  payload?: Record<string, unknown>;
  /** Whether it runs unless switched off. */
  enabledByDefault: boolean;
}

/**
 * The jobs Shelvarr knows how to run on a timer.
 *
 * Metadata refresh is on by default because it's cheap and keeps issue lists
 * current. The sweeps that touch files or download things are off by default:
 * that should be a decision, not a surprise.
 */
export const DEFAULT_SCHEDULES: ScheduleDefinition[] = [
  {
    name: 'book_scan_all',
    taskType: 'book_scan_all',
    intervalSeconds: 24 * HOUR,
    description: 'Scan every book library for new and removed files',
    category: 'books',
    enabledByDefault: true,
  },
  {
    name: 'book_metadata_all',
    taskType: 'metadata',
    intervalSeconds: 24 * HOUR,
    description: 'Look up metadata for books that still have none',
    category: 'books',
    payload: { unmatchedOnly: true },
    enabledByDefault: true,
  },
  {
    name: 'book_organize_all',
    taskType: 'book_organize_all',
    intervalSeconds: 24 * HOUR,
    description: 'Rename and move book files to match the template',
    category: 'books',
    enabledByDefault: false,
  },
  {
    name: 'book_resume',
    taskType: 'book_resume',
    intervalSeconds: 15 * 60,
    description: 'Resume interrupted book downloads',
    category: 'books',
    // Same threshold as comic_resume: long enough that a download still
    // making progress is never mistaken for an orphan.
    payload: { staleMinutes: 30, limit: 25 },
    enabledByDefault: true,
  },
  {
    name: 'book_search_all',
    taskType: 'book_search_all',
    intervalSeconds: 24 * HOUR,
    description: 'Search for wanted books on shadow-library sources and download them',
    category: 'books',
    payload: { limit: 100 },
    // Mirrors comic_search_all: this hits external, unofficial sources, so it
    // is an explicit opt-in rather than something that runs unprompted.
    enabledByDefault: false,
  },
  {
    name: 'comic_update_all',
    taskType: 'comic_update_all',
    intervalSeconds: 24 * HOUR,
    description: 'Refresh comic metadata from ComicVine',
    category: 'comics',
    payload: { maxAgeHours: 24, limit: 25 },
    enabledByDefault: true,
  },
  {
    name: 'comic_resume',
    taskType: 'comic_resume',
    intervalSeconds: 15 * 60,
    description: 'Resume interrupted comic downloads and tidy the scratch directory',
    category: 'comics',
    // Longer than the longest rate-limit backoff, so a download waiting out a
    // host is not taken from the process already retrying it.
    payload: { staleMinutes: 30, limit: 25 },
    enabledByDefault: true,
  },
  {
    name: 'comic_search_all',
    taskType: 'comic_search_all',
    intervalSeconds: 24 * HOUR,
    description: 'Search GetComics for missing issues and download them',
    category: 'comics',
    payload: { limit: 100 },
    enabledByDefault: false,
  },
  {
    name: 'auth_prune',
    taskType: 'auth_prune',
    intervalSeconds: 24 * HOUR,
    description: 'Remove expired sessions and sign-in codes',
    category: 'system',
    enabledByDefault: true,
  },
  {
    name: 'backup',
    taskType: 'backup',
    intervalSeconds: 24 * HOUR,
    description: 'Snapshot the database, and upload it if Backblaze is configured',
    category: 'system',
    // On by default. It writes a few megabytes next to the database and is
    // the one job whose absence is only ever noticed too late.
    enabledByDefault: true,
  },
  {
    name: 'source_health',
    taskType: 'source_health',
    intervalSeconds: 15 * 60,
    description: 'Check which book download sources are reachable',
    category: 'books',
    enabledByDefault: true,
  },
];

export interface Schedule {
  name: string;
  taskType: TaskType;
  intervalSeconds: number;
  /** Unix seconds. */
  nextRun: number;
  lastRun: number | null;
  enabled: boolean;
  payload: Record<string, unknown> | null;
  /** From `DEFAULT_SCHEDULES`; empty for anything added by hand. */
  description: string;
  /** From `DEFAULT_SCHEDULES`; guessed from the name for anything added by hand. */
  category: ScheduleCategory;
}

interface ScheduleRow {
  name: string;
  task_type: string;
  interval_seconds: number;
  next_run: number;
  last_run: number | null;
  enabled: number;
  payload: string | null;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function rowToSchedule(row: ScheduleRow): Schedule {
  const definition = DEFAULT_SCHEDULES.find((schedule) => schedule.name === row.name);

  let payload: Record<string, unknown> | null = null;
  if (row.payload) {
    try {
      payload = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      payload = null;
    }
  }

  return {
    name: row.name,
    taskType: row.task_type as TaskType,
    intervalSeconds: row.interval_seconds,
    nextRun: row.next_run,
    lastRun: row.last_run,
    enabled: row.enabled === 1,
    payload,
    description: definition?.description ?? '',
    // A row added by hand has no definition to read; the task type says which
    // tab it belongs on well enough to keep it visible.
    category: definition?.category ?? (row.task_type.startsWith('comic_') ? 'comics' : 'books'),
  };
}

/**
 * Create any missing schedule rows, and bring unanswered ones up to date with
 * what the code now ships.
 *
 * The interval and the on/off switch belong to whoever set them — but "set by
 * someone" and "left as it was created" are different things, and for a long
 * time this could not tell them apart: it inserted a row once and never looked
 * at it again, so a default that changed afterwards only ever reached fresh
 * installs. A job shipped as on-by-default stayed off on every existing
 * server, forever, and nothing said why.
 *
 * Each row therefore records the default it was given. A stored value still
 * equal to its recorded default is one nobody has answered, so a new default
 * replaces it; a value that differs is somebody's decision and is left alone.
 * Either way the recorded default is updated, so the next change is judged
 * against what this version shipped rather than what the first one did.
 *
 * The payload is not user-editable, so it always comes from the code.
 */
export function ensureDefaultSchedules(): void {
  const now = nowSeconds();

  for (const schedule of DEFAULT_SCHEDULES) {
    const enabled = schedule.enabledByDefault ? 1 : 0;
    execute(
      `INSERT INTO scheduled_tasks
         (name, task_type, interval_seconds, next_run, enabled, payload,
          default_enabled, default_interval_seconds)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         enabled = CASE
           WHEN scheduled_tasks.enabled IS scheduled_tasks.default_enabled
             THEN excluded.enabled
           ELSE scheduled_tasks.enabled
         END,
         interval_seconds = CASE
           WHEN scheduled_tasks.interval_seconds IS scheduled_tasks.default_interval_seconds
             THEN excluded.interval_seconds
           ELSE scheduled_tasks.interval_seconds
         END,
         -- A row we actually changed starts a fresh interval, the same way
         -- toggling it by hand does. One we left alone keeps its place in the
         -- queue, including a run that is already overdue.
         next_run = CASE
           WHEN (scheduled_tasks.enabled IS scheduled_tasks.default_enabled
                 AND scheduled_tasks.enabled <> excluded.enabled)
             OR (scheduled_tasks.interval_seconds IS scheduled_tasks.default_interval_seconds
                 AND scheduled_tasks.interval_seconds <> excluded.interval_seconds)
             THEN excluded.next_run
           ELSE scheduled_tasks.next_run
         END,
         task_type = excluded.task_type,
         payload = excluded.payload,
         default_enabled = excluded.default_enabled,
         default_interval_seconds = excluded.default_interval_seconds`,
      [
        schedule.name,
        schedule.taskType,
        schedule.intervalSeconds,
        now + schedule.intervalSeconds,
        enabled,
        schedule.payload ? JSON.stringify(schedule.payload) : null,
        enabled,
        schedule.intervalSeconds,
      ]
    );
  }
}

export function listSchedules(): Schedule[] {
  return query<ScheduleRow>('SELECT * FROM scheduled_tasks ORDER BY name ASC').map(rowToSchedule);
}

export function getSchedule(name: string): Schedule | null {
  const row = queryOne<ScheduleRow>('SELECT * FROM scheduled_tasks WHERE name = ?', [name]);
  return row ? rowToSchedule(row) : null;
}

/**
 * Change how often a job runs. The next run is rescheduled from now, so
 * shortening an interval doesn't fire immediately.
 */
export function setScheduleInterval(name: string, intervalSeconds: number): void {
  if (intervalSeconds < 60) {
    throw new Error('Interval must be at least 60 seconds');
  }
  execute(
    'UPDATE scheduled_tasks SET interval_seconds = ?, next_run = ? WHERE name = ?',
    [intervalSeconds, nowSeconds() + intervalSeconds, name]
  );
}

export function setScheduleEnabled(name: string, enabled: boolean): void {
  const schedule = getSchedule(name);
  if (!schedule) throw new Error(`No schedule named ${name}`);

  execute('UPDATE scheduled_tasks SET enabled = ?, next_run = ? WHERE name = ?', [
    enabled ? 1 : 0,
    // Re-enabling starts a fresh interval rather than firing straight away.
    enabled ? nowSeconds() + schedule.intervalSeconds : schedule.nextRun,
    name,
  ]);
}

/** Run a job now, without disturbing its schedule. */
export function runScheduleNow(name: string): number {
  const schedule = getSchedule(name);
  if (!schedule) throw new Error(`No schedule named ${name}`);

  const task = enqueueTask(schedule.taskType, schedule.payload ?? {});
  execute('UPDATE scheduled_tasks SET last_run = ? WHERE name = ?', [nowSeconds(), name]);
  return task.id;
}

/**
 * Claim every job that is due, moving each one's next run forward in the same
 * statement. Two processes ticking at once cannot both claim the same row.
 */
export function claimDueSchedules(now = nowSeconds()): Schedule[] {
  const rows = getDb()
    .prepare(
      `UPDATE scheduled_tasks
          SET next_run = ? + interval_seconds,
              last_run = ?
        WHERE enabled = 1 AND next_run <= ?
        RETURNING *`
    )
    .all(now, now, now) as ScheduleRow[];

  return rows.map(rowToSchedule);
}

/** Claim what's due and queue it. Returns the tasks that were started. */
export function runDueSchedules(): Array<{ name: string; taskId: number }> {
  const started: Array<{ name: string; taskId: number }> = [];

  for (const schedule of claimDueSchedules()) {
    try {
      const task = enqueueTask(schedule.taskType, schedule.payload ?? {});
      started.push({ name: schedule.name, taskId: task.id });
      log.info('Scheduled job started', { name: schedule.name, taskId: task.id });
    } catch (error) {
      log.error('Scheduled job failed to start', { name: schedule.name, error });
    }
  }

  return started;
}

/** How often the scheduler looks for due jobs. */
const TICK_MS = 60_000;

/**
 * `setInterval` is typed as returning a number under DOM lib and a `Timeout`
 * under Node's; this module is only ever run on the server, so take whichever
 * the ambient types give us.
 */
type IntervalHandle = ReturnType<typeof setInterval>;

let timer: IntervalHandle | null = null;

/** Whether recurring jobs may run: Settings → Server, else SCHEDULER_ENABLED. */
export function isSchedulerEnabled(): boolean {
  return storedFlag('SCHEDULER_ENABLED') ?? process.env['SCHEDULER_ENABLED'] !== 'false';
}

/**
 * Start ticking. The switch is checked on every tick, so turning recurring
 * jobs on or off needs no restart. Safe to call more than once — the second call is a no-op —
 * and safe to run in several processes, because claiming is atomic.
 */
export function startScheduler(options: { tickMs?: number } = {}): void {
  if (timer) return;

  ensureDefaultSchedules();

  const tick = () => {
    try {
      if (isSchedulerEnabled()) runDueSchedules();
    } catch (error) {
      log.error('Scheduler tick failed', { error });
    }
  };

  const handle = setInterval(tick, options.tickMs ?? TICK_MS);
  // Don't hold the process open; a CLI that imports this should still exit.
  (handle as { unref?: () => void }).unref?.();
  timer = handle;

  log.info('Scheduler started', {
    tickMs: options.tickMs ?? TICK_MS,
    enabled: isSchedulerEnabled(),
  });
}

export function stopScheduler(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
  log.info('Scheduler stopped');
}

export function isSchedulerRunning(): boolean {
  return timer !== null && isSchedulerEnabled();
}
