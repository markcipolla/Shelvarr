import Database from 'better-sqlite3';
import { readFileSync, mkdirSync, existsSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import type {
  WantedBook,
  DownloadSourceConfig,
  SourceMirror,
  SourceStatusCache,
  ComicVolumeSummary,
  ComicVolumeDetail,
  ComicIssueSummary,
  ComicFileRef,
  ComicGeneralFile,
  BlocklistReason,
  ComicBlocklistEntry,
  ComicDownload,
  ComicDownloadFailureReason,
  ComicDownloadLink,
  ComicDownloadState,
  DownloadHost,
  IssueNumber,
  BookDownload,
  BookDownloadLink,
  BookDownloadState,
  BookDownloadSource,
  BookBlocklistEntry,
  ComicFile,
  ComicIssueMetadata,
  ComicRootFolder,
  ComicVolume,
  ComicVolumeMetadata,
  User,
  UserRole,
  Session,
  AuthClient,
  AuthenticatedSession,
  SourceNetworkSettings,
} from '@shelvarr/types';

import { uniqueComicSlug } from './comic-slug';
import { decryptSecret, encryptSecret, initSecrets, isEncrypted } from './secrets';

export { slugify, baseComicSlug, uniqueComicSlug } from './comic-slug';
export { encryptSecret, decryptSecret, isEncrypted, initSecrets, resetSecretsCache, secretKeyPath } from './secrets';

// ---------------------------------------------------------------------------
// Timestamps
//
// Every timestamp column in the schema is written by SQLite's CURRENT_TIMESTAMP
// and so is stored as "YYYY-MM-DD HH:MM:SS" — always UTC, but with nothing on
// it to say so. That format is load-bearing: it sorts lexicographically, which
// is what lets session and login-code expiry be compared in SQL against
// CURRENT_TIMESTAMP rather than in JavaScript, so the two can never disagree
// about a timezone. The stored format therefore stays exactly as it is.
//
// The catch is that `new Date("2026-09-16 01:54:53")` reads that string as
// *local* time, so a reader in AEST places every row ten hours further into the
// past than it really is. Anything leaving the database for a client, or being
// parsed into a Date here, goes through `sqlTimeToIso` first; anything arriving
// from a client to be compared against a column goes through `isoToSqlTime`.
// ---------------------------------------------------------------------------

/** SQLite's CURRENT_TIMESTAMP shape: "YYYY-MM-DD HH:MM:SS", UTC, no zone. */
const SQLITE_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/;

/**
 * Mark a stored timestamp as the UTC instant it actually is.
 *
 * Anything not in SQLite's shape — a value already written from JavaScript as
 * ISO, an empty placeholder, null — is passed through untouched, so this is
 * idempotent and safe over columns written from both sides.
 */
export function sqlTimeToIso(value: string): string;
export function sqlTimeToIso(value: string | null): string | null;
export function sqlTimeToIso(value: string | null): string | null {
  if (value === null || !SQLITE_TIMESTAMP.test(value)) return value;
  return `${value.replace(' ', 'T')}Z`;
}

/**
 * Put an instant back into the stored format, for comparing against a column.
 *
 * The inverse of `sqlTimeToIso`: a client that hands us back a cursor we gave
 * it is holding an ISO string, and binding that straight into `WHERE
 * updated_at > ?` would compare 'T' against ' ' and silently skip rows.
 * Returns null for anything unparseable, so callers can reject it.
 */
export function isoToSqlTime(value: string): string | null {
  if (SQLITE_TIMESTAMP.test(value)) return value;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

// Get directory of this file
let __dbDirname: string;
try {
  const __filename = fileURLToPath(import.meta.url);
  __dbDirname = dirname(__filename);
} catch {
  // Fallback for bundled environments
  __dbDirname = process.cwd();
}

let db: Database.Database | null = null;

/**
 * Find the schema.sql file in various possible locations
 */
function findSchemaPath(): string {
  const possiblePaths = [
    join(__dbDirname, '..', 'schema.sql'),
    join(__dbDirname, 'schema.sql'),
    join(process.cwd(), 'packages', 'db', 'schema.sql'),
    resolve('packages', 'db', 'schema.sql'),
  ];

  for (const p of possiblePaths) {
    if (existsSync(p)) {
      return p;
    }
  }

  throw new Error(`schema.sql not found. Tried: ${possiblePaths.join(', ')}`);
}

/**
 * Block the current thread for `ms` milliseconds without busy-waiting.
 * Used to back off between retries while better-sqlite3 (which is fully
 * synchronous) holds the thread.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run a SQLite operation, retrying on SQLITE_BUSY. busy_timeout covers most
 * lock waits, but switching a fresh database to WAL needs an exclusive lock
 * that SQLite can refuse outright when many connections do it at once — which
 * is what happens during `next build`, where ~11 worker processes initialize
 * the same database file simultaneously.
 */
function withBusyRetry<T>(fn: () => T): T {
  const maxAttempts = 40;
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (error) {
      const code = (error as { code?: string }).code;
      if ((code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT') && attempt < maxAttempts) {
        sleepSync(50 * attempt);
        continue;
      }
      throw error;
    }
  }
}

export interface InitDatabaseOptions {
  /**
   * The data directory, for anything that lives beside the database rather
   * than in it — currently just the key that encrypts stored secrets. Defaults
   * to the directory holding `dbPath`.
   */
  dataDir?: string;
}

/**
 * Initialize the database connection and run migrations
 */
export function initDatabase(dbPath: string, options: InitDatabaseOptions = {}): Database.Database {
  try {
    // Ensure data directory exists
    const dbDir = dirname(dbPath);
    mkdirSync(dbDir, { recursive: true });

    // Where the key that encrypts stored secrets lives. Injected by the caller
    // (apps/web hands over `config.dataDir`); the directory holding the
    // database is the right answer for every other caller, including tests.
    initSecrets(options.dataDir ?? dbDir);

    console.log(`Opening SQLite database at: ${dbPath}`);

    // Create database connection
    db = new Database(dbPath);
    const database = db;
    console.log('Database connection created');

    // Wait for locks instead of failing immediately.
    database.pragma('busy_timeout = 15000');

    // Enable WAL mode for better performance. The switch needs an exclusive
    // lock, so retry it: when many processes initialize the same file at once
    // (e.g. next build's page-data workers) the loser of the race otherwise
    // gets an immediate SQLITE_BUSY that busy_timeout does not cover.
    withBusyRetry(() => database.pragma('journal_mode = WAL'));
    console.log('WAL mode enabled');
    database.pragma('foreign_keys = ON');
    console.log('Foreign keys enabled');

    // Run schema + migrations inside a single IMMEDIATE transaction so the
    // write lock is taken up front (waitable via busy_timeout) rather than
    // upgrading mid-statement, and retry the whole block on contention.
    const schemaPath = findSchemaPath();
    console.log(`Loading schema from: ${schemaPath}`);
    const schema = readFileSync(schemaPath, 'utf-8');
    withBusyRetry(() => {
      database.exec('BEGIN IMMEDIATE');
      try {
        database.exec(schema);
        runMigrations(database);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    });
    console.log('Schema loaded');
    console.log('Migrations complete');

    console.log('Database initialized successfully');

    return db;
  } catch (error) {
    console.error('Failed to initialize database:', error);
    throw error;
  }
}

/** Default name for a library added by path alone: the folder's own name. */
function libraryNameForPath(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/**
 * Run database migrations for schema updates
 */
function runMigrations(database: Database.Database): void {
  // Check if libraries table has 'type' column
  const librariesInfo = database.prepare("PRAGMA table_info(libraries)").all() as Array<{ name: string }>;
  const hasTypeColumn = librariesInfo.some(col => col.name === 'type');

  if (!hasTypeColumn) {
    console.log('Running migration: adding type column to libraries');
    database.exec("ALTER TABLE libraries ADD COLUMN type TEXT DEFAULT 'book'");
  }

  // Check if books table has 'series' column (for multiple series support)
  const booksInfo = database.prepare("PRAGMA table_info(books)").all() as Array<{ name: string }>;
  const hasSeriesColumn = booksInfo.some(col => col.name === 'series');

  if (!hasSeriesColumn) {
    console.log('Running migration: adding series column to books');
    database.exec("ALTER TABLE books ADD COLUMN series TEXT");
  }

  // Check if books table has 'extension' column
  const hasExtensionColumn = booksInfo.some(col => col.name === 'extension');

  if (!hasExtensionColumn) {
    console.log('Running migration: adding extension column to books');
    database.exec("ALTER TABLE books ADD COLUMN extension TEXT");
  }

  // Komga integration was removed; drop the ids it left behind. The index goes
  // first because SQLite refuses to drop an indexed column.
  if (booksInfo.some(col => col.name === 'komga_book_id')) {
    console.log('Running migration: dropping komga_book_id column from books');
    database.exec('DROP INDEX IF EXISTS idx_books_komga_book_id');
    database.exec('ALTER TABLE books DROP COLUMN komga_book_id');
  }

  if (librariesInfo.some(col => col.name === 'komga_library_id')) {
    console.log('Running migration: dropping komga_library_id column from libraries');
    database.exec('ALTER TABLE libraries DROP COLUMN komga_library_id');
  }

  // Settings nothing reads any more: credentials for integrations that were
  // removed, and the metadata source on/off map, which never switched anything.
  const staleSettings = database
    .prepare(
      `DELETE FROM settings WHERE key IN (
        'kapowarr_url', 'kapowarr_api_key',
        'komga_url', 'komga_username', 'komga_password', 'komga_api_key',
        'metadata_sources'
      )`
    )
    .run();
  if (staleSettings.changes > 0) {
    console.log(`Running migration: removed ${staleSettings.changes} unused settings`);
  }

  // Per-source networking: an optional proxy (for ISPs that DNS-block these
  // domains) and an optional User-Agent override. Both nullable — a source
  // with neither behaves exactly as it did before.
  const sourceConfigInfo = database
    .prepare('PRAGMA table_info(download_source_config)')
    .all() as Array<{ name: string }>;
  for (const column of ['proxy_url', 'user_agent']) {
    if (sourceConfigInfo.some((col) => col.name === column)) continue;
    console.log(`Running migration: adding ${column} column to download_source_config`);
    database.exec(`ALTER TABLE download_source_config ADD COLUMN ${column} TEXT`);
  }

  // Check if author_works table has 'language' column
  const authorWorksInfo = database.prepare("PRAGMA table_info(author_works)").all() as Array<{ name: string }>;
  const hasLanguageColumn = authorWorksInfo.some(col => col.name === 'language');

  if (!hasLanguageColumn) {
    console.log('Running migration: adding language column to author_works');
    database.exec("ALTER TABLE author_works ADD COLUMN language TEXT");
  }

  // Check if books table has 'deleted_at' column (for sync tombstones)
  const hasDeletedAtColumn = booksInfo.some(col => col.name === 'deleted_at');

  if (!hasDeletedAtColumn) {
    console.log('Running migration: adding deleted_at column to books');
    database.exec("ALTER TABLE books ADD COLUMN deleted_at TEXT");
  }

  // Backfill FTS indexes if they're empty but source tables are not.
  // Happens the first time FTS is introduced against an existing database.
  const booksFtsCount = database.prepare('SELECT COUNT(*) AS c FROM books_fts').get() as { c: number };
  const booksCount = database.prepare('SELECT COUNT(*) AS c FROM books').get() as { c: number };
  if (booksFtsCount.c === 0 && booksCount.c > 0) {
    console.log('Running migration: backfilling books_fts');
    database.exec("INSERT INTO books_fts(books_fts) VALUES('rebuild')");
  }

  // Comic library ownership: columns added when Shelvarr took the comic
  // library in-house.
  const comicsInfo = database.prepare('PRAGMA table_info(comics)').all() as Array<{ name: string }>;
  const comicColumns: Array<[string, string]> = [
    ['alt_title', 'TEXT'],
    // 1 once Shelvarr owns this volume's metadata and files; 0 while it is
    // still a read-only mirror from a previous manager.
    ['managed', 'INTEGER NOT NULL DEFAULT 0'],
    ['root_folder_id', 'INTEGER REFERENCES comic_root_folders(id) ON DELETE SET NULL'],
    // Folder chosen by hand; mass rename leaves it alone.
    ['custom_folder', 'INTEGER NOT NULL DEFAULT 0'],
    // Unix seconds of the last successful ComicVine refresh.
    ['last_cv_fetch', 'INTEGER NOT NULL DEFAULT 0'],
    ['cover', 'BLOB'],
    ['cover_url', 'TEXT'],
    // What /comics/<slug> routes on. Nullable so the column can be added to an
    // existing library; backfilled immediately below.
    ['slug', 'TEXT'],
  ];
  for (const [name, definition] of comicColumns) {
    if (comicsInfo.some((col) => col.name === name)) continue;
    console.log(`Running migration: adding ${name} column to comics`);
    database.exec(`ALTER TABLE comics ADD COLUMN ${name} ${definition}`);
  }
  // NULLs are distinct in SQLite, so this tolerates rows waiting to be
  // backfilled while still keeping handed-out slugs unique.
  database.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_comics_slug ON comics(slug)');
  backfillComicSlugs(database);

  // Comic root folders are libraries now: a comic root's name, path and type
  // live on a `libraries` row of type 'comic', so both kinds of library are
  // created and listed in one place. The table stays because
  // comics.root_folder_id references it.
  const rootFolderInfo = database
    .prepare('PRAGMA table_info(comic_root_folders)')
    .all() as Array<{ name: string }>;
  if (!rootFolderInfo.some((col) => col.name === 'library_id')) {
    console.log('Running migration: adding library_id column to comic_root_folders');
    database.exec(
      'ALTER TABLE comic_root_folders ADD COLUMN library_id INTEGER REFERENCES libraries(id) ON DELETE CASCADE'
    );
  }
  const unlinkedRoots = database
    .prepare('SELECT id, path FROM comic_root_folders WHERE library_id IS NULL')
    .all() as Array<{ id: number; path: string }>;
  if (unlinkedRoots.length > 0) {
    console.log(`Running migration: giving ${unlinkedRoots.length} comic root folder(s) a library`);
    const findLibrary = database.prepare("SELECT id FROM libraries WHERE path = ?");
    const createLibrary = database.prepare(
      "INSERT INTO libraries (name, path, type) VALUES (?, ?, 'comic')"
    );
    const link = database.prepare('UPDATE comic_root_folders SET library_id = ? WHERE id = ?');
    for (const root of unlinkedRoots) {
      const existing = findLibrary.get(root.path) as { id: number } | undefined;
      const libraryId =
        existing?.id ?? Number(createLibrary.run(libraryNameForPath(root.path), root.path).lastInsertRowid);
      link.run(libraryId, root.id);
    }
  }
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_comic_root_folders_library ON comic_root_folders(library_id)'
  );

  // Volumes mirrored in before Shelvarr owned comics were never given a root
  // folder, so their library counted 0 of them and every library-scoped job
  // skipped them. With one comic root there is only one place they can belong.
  // ponytail: single-root backfill; a second root needs a human to split them.
  const [onlyRoot, ...otherRoots] = database
    .prepare('SELECT id FROM comic_root_folders')
    .all() as Array<{ id: number }>;
  if (onlyRoot && otherRoots.length === 0) {
    const orphaned = database
      .prepare('UPDATE comics SET root_folder_id = ? WHERE root_folder_id IS NULL')
      .run(onlyRoot.id);
    if (orphaned.changes > 0) {
      console.log(`Running migration: put ${orphaned.changes} comic volume(s) in their root folder`);
    }
  }

  // Download retries: alternate links to fall back to, and the attempt count
  // that bounds how often a rate-limited download is re-tried.
  const comicDownloadsInfo = database
    .prepare('PRAGMA table_info(comic_downloads)')
    .all() as Array<{ name: string }>;
  const comicDownloadColumns: Array<[string, string]> = [
    ['alternate_links', 'TEXT'],
    ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
    // No DEFAULT: SQLite rejects a non-constant one in ALTER TABLE, so
    // existing rows are backfilled below instead.
    ['heartbeat_at', 'TEXT'],
    // Why a download was abandoned. Rows that failed before this existed keep
    // a null reason and are shown by their error string instead.
    ['failure_reason', 'TEXT'],
  ];
  for (const [name, definition] of comicDownloadColumns) {
    if (comicDownloadsInfo.some((col) => col.name === name)) continue;
    console.log(`Running migration: adding ${name} column to comic_downloads`);
    database.exec(`ALTER TABLE comic_downloads ADD COLUMN ${name} ${definition}`);
    if (name === 'heartbeat_at') {
      // Anything already in the queue counts as alive from now, so the first
      // resume sweep doesn't restart downloads that were only just running.
      database.exec('UPDATE comic_downloads SET heartbeat_at = CURRENT_TIMESTAMP');
    }
  }
  database.exec(
    'CREATE INDEX IF NOT EXISTS idx_comic_downloads_heartbeat ON comic_downloads(state, heartbeat_at)'
  );

  // History rows carry the same reason, so a failure still says why after the
  // download row has been cleared out of the queue.
  const comicDownloadHistoryInfo = database
    .prepare('PRAGMA table_info(comic_download_history)')
    .all() as Array<{ name: string }>;
  if (!comicDownloadHistoryInfo.some((col) => col.name === 'failure_reason')) {
    console.log('Running migration: adding failure_reason column to comic_download_history');
    database.exec('ALTER TABLE comic_download_history ADD COLUMN failure_reason TEXT');
  }

  const comicIssuesInfo = database.prepare('PRAGMA table_info(comic_issues)').all() as Array<{ name: string }>;
  if (!comicIssuesInfo.some((col) => col.name === 'comicvine_volume_id')) {
    console.log('Running migration: adding comicvine_volume_id column to comic_issues');
    database.exec('ALTER TABLE comic_issues ADD COLUMN comicvine_volume_id INTEGER');
  }

  // Magic links became six-character codes. The old table only ever held
  // links that expire within minutes, so there is nothing worth carrying over
  // — anyone mid-sign-in simply asks for a code instead.
  const hasLoginTokens = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'login_tokens'")
    .get();
  if (hasLoginTokens) {
    console.log('Running migration: replacing login_tokens with login_codes');
    database.exec('DROP TABLE login_tokens');
  }

  // Schedules record the default the code last shipped for them, so a changed
  // default can reach an existing install.
  //
  // Before this, `ensureDefaultSchedules` inserted a row once and then left it
  // alone forever, on the grounds that the interval and the on/off switch
  // belong to whoever set them. True — but it could not tell a decision from a
  // leftover, so a default that changed after a row existed never applied
  // again. Six of ten jobs here were running on an interval the code had
  // stopped asking for, and two comic jobs shipped as on-by-default sat off.
  //
  // Backfilling the recorded default from the stored value says "nobody has
  // answered this yet", which is exactly what we know: no edit was ever
  // recorded. The first start after this adopts the current defaults, and
  // from then on an edit is distinguishable and survives.
  const scheduledTasksInfo = database
    .prepare('PRAGMA table_info(scheduled_tasks)')
    .all() as Array<{ name: string }>;
  for (const column of ['default_enabled', 'default_interval_seconds']) {
    if (scheduledTasksInfo.some((col) => col.name === column)) continue;
    console.log(`Running migration: adding ${column} column to scheduled_tasks`);
    database.exec(`ALTER TABLE scheduled_tasks ADD COLUMN ${column} INTEGER`);
  }
  const unrecorded = database
    .prepare(
      `UPDATE scheduled_tasks
          SET default_enabled = enabled,
              default_interval_seconds = interval_seconds
        WHERE default_enabled IS NULL OR default_interval_seconds IS NULL`
    )
    .run();
  if (unrecorded.changes > 0) {
    console.log(
      `Running migration: recorded the shipped default for ${unrecorded.changes} schedule(s)`
    );
  }

  // Every `no-working-links` blocklist entry was written by a rule that could
  // not tell a dead article from an unreachable one: when no link resolved,
  // the article was blocklisted permanently — including when the reason was
  // GetComics rate-limiting a library sweep, which is precisely what a large
  // sweep provokes. Articles whose links serve the file perfectly well ended
  // up skipped forever, and nothing surfaced it.
  //
  // The rule is fixed; these rows are its output, so they go. They are a
  // cache of failures, and re-checking one costs a single resolve. Entries
  // from a link that really did prove broken (`link-broken`) and ones added
  // by hand (`added-by-user`) are evidence of something and stay.
  const staleBlocklist = database
    .prepare("DELETE FROM comic_blocklist WHERE reason = 'no-working-links'")
    .run();
  if (staleBlocklist.changes > 0) {
    console.log(
      `Running migration: cleared ${staleBlocklist.changes} comic blocklist ` +
        'entries recorded as no-working-links (could not distinguish a dead ' +
        'article from a rate-limited one)'
    );
  }

  // Book downloads got a real queue (book_downloads/book_download_history/
  // book_blocklist, mirroring the comic acquisition tables). The old
  // `downloads` table was never read or written by anything, so there is no
  // data to carry over — just the table itself to retire.
  const hasOldDownloads = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'downloads'")
    .get();
  if (hasOldDownloads) {
    console.log('Running migration: dropping unused downloads table (replaced by book_downloads)');
    database.exec('DROP TABLE downloads');
  }

  const comicsFtsCount = database.prepare('SELECT COUNT(*) AS c FROM comics_fts').get() as { c: number };
  const comicsCount = database.prepare('SELECT COUNT(*) AS c FROM comics').get() as { c: number };
  if (comicsFtsCount.c === 0 && comicsCount.c > 0) {
    console.log('Running migration: backfilling comics_fts');
    database.exec("INSERT INTO comics_fts(comics_fts) VALUES('rebuild')");
  }

  // Rate-limit retries: records when a rate-limited task is due to be
  // retried, so a restart can rebuild the in-memory retry queue from the
  // database instead of losing it.
  const tasksInfo = database.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>;
  if (!tasksInfo.some((col) => col.name === 'not_before')) {
    console.log('Running migration: adding not_before column to tasks');
    database.exec('ALTER TABLE tasks ADD COLUMN not_before TEXT');
  }

  seedSourceMirrors(database);
  retireDeadMirrors(database);

  migrateProgressToPerUser(database);
  adoptComicPathsIntoLibraries(database);
}

/**
 * Replace shipped mirror domains that have since died with the ones that
 * replaced them.
 *
 * `seedSourceMirrors` only ever runs once, so a database seeded before a
 * domain was taken down keeps pointing at it forever — and a dead domain
 * that gets re-registered as a parked for-sale page answers HTTP 200 with
 * HTML, which reads to the scrapers as "this source's markup changed"
 * rather than "this domain isn't the source any more".
 *
 * Only rows still marked `added_by = 'seed'` are touched: a domain an
 * operator typed in Settings is their call, even if we think it is dead.
 * Each retirement is keyed by its own settings marker so adding the next
 * one doesn't re-run the previous.
 */
const RETIRED_MIRRORS: Array<{
  marker: string;
  source: string;
  dead: string[];
  replacements: string[];
}> = [
  {
    // annas-archive.org was suspended in January 2026 and .li was deleted
    // from the registry that March; the name is now a parked ad page.
    marker: 'retired_mirrors_annas_2026_10',
    source: 'annas',
    dead: ['annas-archive.org', 'annas-archive.li', 'annas-archive.se'],
    replacements: ['annas-archive.gl', 'annas-archive.pk', 'annas-archive.gd'],
  },
];

function retireDeadMirrors(database: Database.Database): void {
  const seen = database.prepare('SELECT value FROM settings WHERE key = ?');
  const mark = database.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
  const drop = database.prepare(
    "DELETE FROM source_mirrors WHERE source = ? AND domain = ? AND added_by = 'seed'"
  );
  const dropStatus = database.prepare('DELETE FROM source_status_cache WHERE source = ?');
  const nextPriority = database.prepare(
    'SELECT COALESCE(MAX(priority), -1) + 1 AS p FROM source_mirrors WHERE source = ?'
  );
  const add = database.prepare(
    `INSERT OR IGNORE INTO source_mirrors (source, domain, priority, enabled, added_by)
     VALUES (?, ?, ?, 1, 'seed')`
  );

  for (const retirement of RETIRED_MIRRORS) {
    if (seen.get(retirement.marker)) continue;

    let removed = 0;
    for (const domain of retirement.dead) {
      removed += drop.run(retirement.source, domain).changes;
      // Same key shape as `mirrorStatusKey`, which lives downstream of this
      // package. Leaving the row would keep the dead mirror in the
      // Settings status list, which maps every cached row it finds.
      dropStatus.run(`${retirement.source}:${domain}`);
    }

    let added = 0;
    for (const domain of retirement.replacements) {
      const { p } = nextPriority.get(retirement.source) as { p: number };
      added += add.run(retirement.source, domain, p).changes;
    }

    if (removed > 0 || added > 0) {
      console.log(
        `Running migration: retired ${removed} dead ${retirement.source} mirror(s), ` +
          `added ${added} replacement(s)`
      );
    }

    mark.run(retirement.marker, '1');
  }
}

/**
 * Re-root a path recorded under another mount, by finding the shallowest
 * trailing segments of it that name something real under `root`.
 *
 * `/data/Comics/Saga` recorded against a library mounted at
 * `/libraries/comics` becomes `/libraries/comics/Saga`; a nested
 * `/data/Comics/Saga/Volume 01 (2012)` needs two segments and gets them.
 * Returns null when nothing matches, which is the honest answer for a library
 * that simply isn't mounted.
 *
 * ponytail: the shallowest match wins, so two volumes whose recorded folders
 * end in the same name resolve to the same place. Both were already opening
 * the same folder through the path map this replaces, and telling them apart
 * needs a human.
 */
function reRootUnder(root: string, recorded: string): string | null {
  const segments = recorded.split(/[\\/]/).filter(Boolean);
  for (let take = 1; take <= segments.length; take++) {
    const candidate = join(root, ...segments.slice(segments.length - take));
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Rewrite comic paths recorded by the manager Shelvarr adopted a library from.
 *
 * Kapowarr (and Shelvarr before comic libraries existed) recorded the folder
 * as its own container saw it — `/data/Comics/Saga` — which is not where the
 * library is mounted here. That used to be papered over on every read by
 * COMIC_PATH_MAP, an env var every path-touching caller had to remember to
 * apply; the ones that forgot (the scanner, most expensively) saw an empty
 * folder, decided the volume had no files at all, and re-downloaded it on
 * every sweep.
 *
 * So this rewrites the paths once, against the library they belong to, and
 * the map is gone. Only a path that is missing here *and* resolves to a real
 * one under its root folder is touched, so it is a no-op for a library that
 * is already correct, a no-op when the mount is absent, and safe to re-run.
 */
function adoptComicPathsIntoLibraries(database: Database.Database): void {
  const rooted = database
    .prepare(
      `SELECT c.id, c.folder, r.path AS root
         FROM comics c
         JOIN comic_root_folders r ON r.id = c.root_folder_id
        WHERE c.folder IS NOT NULL`
    )
    .all() as Array<{ id: number; folder: string; root: string }>;

  const setFolder = database.prepare('UPDATE comics SET folder = ? WHERE id = ?');
  const filesIn = database.prepare('SELECT id, filepath FROM comic_files WHERE volume_id = ?');
  const setFilePath = database.prepare('UPDATE comic_files SET filepath = ? WHERE id = ?');
  const issuesIn = database.prepare(
    "SELECT id, files FROM comic_issues WHERE volume_id = ? AND files IS NOT NULL AND files != '[]'"
  );
  const setIssueFiles = database.prepare('UPDATE comic_issues SET files = ? WHERE id = ?');

  let volumes = 0;
  let files = 0;

  for (const volume of rooted) {
    if (!existsSync(volume.folder)) {
      const folder = reRootUnder(volume.root, volume.folder);
      if (folder) {
        setFolder.run(folder, volume.id);
        for (const file of filesIn.all(volume.id) as Array<{ id: number; filepath: string }>) {
          if (!file.filepath.startsWith(volume.folder)) continue;
          setFilePath.run(folder + file.filepath.slice(volume.folder.length), file.id);
          files += 1;
        }
        volumes += 1;
      }
    }

    // The pre-comic-library mirror kept an issue's files as JSON on the issue
    // row, and `getComicIssueFileRef` still falls back to it for volumes whose
    // files were never linked. Those paths are recorded the same way.
    for (const issue of issuesIn.all(volume.id) as Array<{ id: number; files: string }>) {
      let refs: Array<{ filepath?: string }>;
      try {
        refs = JSON.parse(issue.files) as Array<{ filepath?: string }>;
      } catch {
        continue;
      }
      let changed = false;
      for (const ref of refs) {
        if (!ref.filepath || existsSync(ref.filepath)) continue;
        const moved = reRootUnder(volume.root, ref.filepath);
        if (!moved) continue;
        ref.filepath = moved;
        changed = true;
        files += 1;
      }
      if (changed) setIssueFiles.run(JSON.stringify(refs), issue.id);
    }
  }

  if (volumes > 0 || files > 0) {
    console.log(
      `Running migration: re-rooted ${volumes} comic folder(s) and ${files} file path(s) ` +
        'into their library'
    );
  }
}

/**
 * Seed `source_mirrors` with the domains that used to be hardcoded in the
 * download services, and drop the status-cache rows keyed by the old
 * per-mirror constants (`libgen_vg`, `annas_li`, `zlib_gl`, …) — health is
 * keyed off the mirror row now.
 *
 * Guarded by a settings marker rather than "is the table empty", so an
 * operator who deliberately removes every mirror of a source in Settings
 * doesn't get them all back on the next restart.
 */
function seedSourceMirrors(database: Database.Database): void {
  const marker = database
    .prepare("SELECT value FROM settings WHERE key = 'source_mirrors_seeded'")
    .get() as { value: string } | undefined;
  if (marker) return;

  console.log('Running migration: seeding source_mirrors from the shipped mirror defaults');

  const insert = database.prepare(
    `INSERT OR IGNORE INTO source_mirrors (source, domain, priority, enabled, added_by)
     VALUES (?, ?, ?, 1, 'seed')`
  );

  for (const [source, domains] of Object.entries(DEFAULT_SOURCE_MIRRORS)) {
    domains.forEach((domain, index) => insert.run(source, domain, index));
  }

  database
    .prepare(
      `DELETE FROM source_status_cache
       WHERE source IN ('libgen_vg', 'libgen_la', 'libgen_bz', 'libgen_gl', 'annas_li', 'zlib_gl')`
    )
    .run();

  database
    .prepare("INSERT INTO settings (key, value) VALUES ('source_mirrors_seeded', '1')")
    .run();
}

/**
 * Give the three read-progress tables a user_id, so a server with accounts
 * keeps one shelf per person.
 *
 * Each table gains `user_id INTEGER NOT NULL DEFAULT 0` and a uniqueness key
 * that includes it. Everything already recorded predates accounts, so it is
 * adopted into user 0 — the shared shelf a server without accounts reads and
 * writes — which leaves a single-user install behaving exactly as before.
 *
 * These have to be full table rebuilds: the old uniqueness keys
 * (`UNIQUE(book_id)`, `issue_id ... UNIQUE`, `UNIQUE(book_id, device_id)`)
 * are backed by SQLite's automatic indexes, which cannot be dropped, and
 * would otherwise keep two people from each having their own row for the
 * same book.
 */
function migrateProgressToPerUser(database: Database.Database): void {
  const hasUserId = (table: string): boolean =>
    (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
      .some((col) => col.name === 'user_id');

  if (!hasUserId('read_progress')) {
    console.log('Running migration: making read_progress per-user');
    database.exec(`
      CREATE TABLE read_progress_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL DEFAULT 0,
        page INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(book_id, user_id)
      );
      INSERT INTO read_progress_migrated (id, book_id, user_id, page, completed, created_at, updated_at)
        SELECT id, book_id, 0, page, completed, created_at, updated_at FROM read_progress;
      DROP TABLE read_progress;
      ALTER TABLE read_progress_migrated RENAME TO read_progress;
    `);
  }

  if (!hasUserId('comic_read_progress')) {
    console.log('Running migration: making comic_read_progress per-user');
    database.exec(`
      CREATE TABLE comic_read_progress_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL DEFAULT 0,
        page INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        total INTEGER,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(issue_id, user_id)
      );
      INSERT INTO comic_read_progress_migrated (id, issue_id, user_id, page, completed, total, created_at, updated_at)
        SELECT id, issue_id, 0, page, completed, total, created_at, updated_at FROM comic_read_progress;
      DROP TABLE comic_read_progress;
      ALTER TABLE comic_read_progress_migrated RENAME TO comic_read_progress;
    `);
  }

  if (!hasUserId('epub_progression')) {
    console.log('Running migration: making epub_progression per-user');
    database.exec(`
      CREATE TABLE epub_progression_migrated (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL DEFAULT 0,
        device_id TEXT NOT NULL DEFAULT 'default',
        locator TEXT NOT NULL,
        progression REAL NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(book_id, user_id, device_id)
      );
      INSERT INTO epub_progression_migrated (id, book_id, user_id, device_id, locator, progression, created_at, updated_at)
        SELECT id, book_id, 0, device_id, locator, progression, created_at, updated_at FROM epub_progression;
      DROP TABLE epub_progression;
      ALTER TABLE epub_progression_migrated RENAME TO epub_progression;
    `);
  }

  const readProgressInfo = database.prepare('PRAGMA table_info(read_progress)').all() as Array<{ name: string }>;
  if (!readProgressInfo.some((c) => c.name === 'dismissed')) {
    console.log('Running migration: adding dismissed column to read_progress');
    database.exec('ALTER TABLE read_progress ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0');
  }

  // Created here rather than in schema.sql: on an existing database the schema
  // is applied before this migration, when the column does not yet exist.
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_read_progress_book ON read_progress(book_id);
    CREATE INDEX IF NOT EXISTS idx_read_progress_user ON read_progress(user_id);
    CREATE INDEX IF NOT EXISTS idx_comic_read_progress_issue ON comic_read_progress(issue_id);
    CREATE INDEX IF NOT EXISTS idx_comic_read_progress_user ON comic_read_progress(user_id);
    CREATE INDEX IF NOT EXISTS idx_epub_progression_book ON epub_progression(book_id);
    CREATE INDEX IF NOT EXISTS idx_epub_progression_user ON epub_progression(user_id);
    CREATE INDEX IF NOT EXISTS idx_reader_annotations_book_user
      ON reader_annotations(book_id, user_id);
  `);
}

/**
 * Give every volume that lacks one a URL slug.
 *
 * Runs on open rather than only when the column is first added, so a row that
 * somehow slipped in without a slug — an older build, a restored backup — is
 * repaired instead of 404ing. Oldest volume first, so the plainest slug goes
 * to the volume that has been around longest and is most likely to be linked.
 */
function backfillComicSlugs(database: Database.Database): void {
  const rows = database
    .prepare(
      `SELECT id, title, year FROM comics
        WHERE slug IS NULL OR slug = ''
        ORDER BY id ASC`
    )
    .all() as Array<{ id: number; title: string; year: number | null }>;
  if (rows.length === 0) return;

  const taken = new Set(
    (
      database
        .prepare("SELECT slug FROM comics WHERE slug IS NOT NULL AND slug != ''")
        .all() as Array<{ slug: string }>
    ).map((row) => row.slug)
  );

  console.log(`Running migration: assigning slugs to ${rows.length} comic volume(s)`);
  const update = database.prepare('UPDATE comics SET slug = ? WHERE id = ?');
  const txn = database.transaction(() => {
    for (const row of rows) {
      const slug = uniqueComicSlug({ title: row.title, year: row.year }, (candidate) =>
        taken.has(candidate)
      );
      taken.add(slug);
      update.run(slug, row.id);
    }
  });
  txn();
}

/**
 * Get the database instance.
 * Auto-initializes from environment variables if not yet initialized.
 */
export function getDb(): Database.Database {
  if (!db) {
    const dataDir = process.env['DATA_DIR'] || process.cwd() + '/data';
    const dbPath = process.env['DB_PATH'] || join(dataDir, 'shelvarr.db');
    initDatabase(dbPath, { dataDir });
  }
  return db!;
}

/**
 * Close the database connection
 */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/**
 * Execute a query and return all rows
 */
export function query<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): T[] {
  const stmt = getDb().prepare(sql);
  return stmt.all(...params) as T[];
}

/**
 * Execute a query and return the first row
 */
export function queryOne<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): T | null {
  const stmt = getDb().prepare(sql);
  const row = stmt.get(...params);
  return (row as T) || null;
}

/**
 * Execute a query that modifies data (INSERT, UPDATE, DELETE)
 */
export function execute(
  sql: string,
  params: unknown[] = []
): { rowCount: number; lastInsertRowid: number } {
  const stmt = getDb().prepare(sql);
  const result = stmt.run(...params);
  return {
    rowCount: result.changes,
    lastInsertRowid: Number(result.lastInsertRowid),
  };
}

/**
 * Execute an INSERT and return the row it wrote.
 *
 * Statements carrying a RETURNING clause are run as readers so SQLite itself
 * hands back the affected row. That matters for upserts: when an
 * `ON CONFLICT DO UPDATE` takes the update branch, `last_insert_rowid()` is
 * left pointing at whatever was inserted last — often a row in an entirely
 * different table — so deriving the id from it either finds nothing or, worse,
 * silently returns somebody else's row.
 */
export function insertReturning<T = Record<string, unknown>>(
  sql: string,
  params: unknown[] = []
): T | null {
  const stmt = getDb().prepare(sql);
  if (stmt.reader) return (stmt.get(...params) as T | undefined) ?? null;

  const result = stmt.run(...params);
  return { id: Number(result.lastInsertRowid) } as T;
}

/**
 * Get a setting value
 */
export function getSetting<T = unknown>(key: string, defaultValue: T | null = null): T | null {
  const row = queryOne<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]);

  if (!row) return defaultValue;

  try {
    return JSON.parse(row.value) as T;
  } catch {
    return row.value as T;
  }
}

/**
 * Set a setting value
 */
export function setSetting(key: string, value: unknown): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  execute(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = ?',
    [key, serialized, serialized]
  );
}

/**
 * Get all settings
 */
export function getAllSettings(): Record<string, unknown> {
  const rows = query<{ key: string; value: string }>('SELECT key, value FROM settings');

  const settings: Record<string, unknown> = {};

  for (const row of rows) {
    try {
      settings[row.key] = JSON.parse(row.value);
    } catch {
      settings[row.key] = row.value;
    }
  }

  return settings;
}

// ============ FlareSolverr Settings ============

export interface FlareSolverrConfig {
  url: string;
  enabled: boolean;
}

export function getFlareSolverrConfig(): FlareSolverrConfig {
  return {
    url: getSetting<string>('flaresolvr_url', '') ?? '',
    enabled: getSetting<boolean>('flaresolvr_enabled', false) ?? false,
  };
}

export function setFlareSolverrConfig(config: Partial<FlareSolverrConfig>): void {
  if (config.url !== undefined) setSetting('flaresolvr_url', config.url);
  if (config.enabled !== undefined) setSetting('flaresolvr_enabled', config.enabled);
}

// ============ BorrowBox Settings ============

/** The library's borrowbox.com subdomain, or '' when BorrowBox isn't set up. */
export function getBorrowBoxLibrary(): string {
  return getSetting<string>('borrowbox_library', '') ?? '';
}

export function setBorrowBoxLibrary(library: string): void {
  setSetting('borrowbox_library', library);
}

// ============ Wanted Books Functions ============

/** The row is the domain shape here, so only the timestamp needs marking. */
function rowToWantedBook<T extends WantedBook | null>(row: T): T {
  return row === null ? row : { ...row, added_at: sqlTimeToIso(row.added_at) };
}

export function getWantedBooks(status?: string): WantedBook[] {
  const rows = status
    ? query<WantedBook>('SELECT * FROM wanted_books WHERE status = ? ORDER BY priority DESC, added_at DESC', [status])
    : query<WantedBook>('SELECT * FROM wanted_books ORDER BY priority DESC, added_at DESC');
  return rows.map(rowToWantedBook);
}

export function getWantedBookById(id: number): WantedBook | null {
  return rowToWantedBook(queryOne<WantedBook>('SELECT * FROM wanted_books WHERE id = ?', [id]));
}

export function addWantedBook(data: {
  hardcover_id?: string;
  title: string;
  author?: string;
  isbn?: string;
  cover_url?: string;
  description?: string;
  priority?: number;
  notes?: string;
}): WantedBook | null {
  const result = execute(
    `INSERT INTO wanted_books (hardcover_id, title, author, isbn, cover_url, description, priority, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [data.hardcover_id || null, data.title, data.author || null, data.isbn || null,
     data.cover_url || null, data.description || null, data.priority || 0, data.notes || null]
  );
  return getWantedBookById(result.lastInsertRowid);
}

export function updateWantedBook(id: number, data: Partial<WantedBook>): boolean {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (data.status !== undefined) { fields.push('status = ?'); values.push(data.status); }
  if (data.priority !== undefined) { fields.push('priority = ?'); values.push(data.priority); }
  if (data.notes !== undefined) { fields.push('notes = ?'); values.push(data.notes); }

  if (fields.length === 0) return false;

  values.push(id);
  const result = execute(`UPDATE wanted_books SET ${fields.join(', ')} WHERE id = ?`, values);
  return result.rowCount > 0;
}

export function deleteWantedBook(id: number): boolean {
  const result = execute('DELETE FROM wanted_books WHERE id = ?', [id]);
  return result.rowCount > 0;
}

export function isBookWanted(hardcoverId?: string, isbn?: string, title?: string): boolean {
  if (hardcoverId) {
    const result = queryOne('SELECT id FROM wanted_books WHERE hardcover_id = ?', [hardcoverId]);
    if (result) return true;
  }
  if (isbn) {
    const result = queryOne('SELECT id FROM wanted_books WHERE isbn = ?', [isbn]);
    if (result) return true;
  }
  if (title) {
    const result = queryOne('SELECT id FROM wanted_books WHERE title = ?', [title]);
    if (result) return true;
  }
  return false;
}

export function markWantedBookAsAcquired(
  hardcoverId?: string,
  isbn?: string,
  title?: string
): WantedBook | null {
  let wantedBook: WantedBook | null = null;

  if (hardcoverId) {
    wantedBook = queryOne<WantedBook>(
      'SELECT * FROM wanted_books WHERE hardcover_id = ? AND status IN (?, ?)',
      [hardcoverId, 'wanted', 'searching']
    );
  }

  if (!wantedBook && isbn) {
    wantedBook = queryOne<WantedBook>(
      'SELECT * FROM wanted_books WHERE isbn = ? AND status IN (?, ?)',
      [isbn, 'wanted', 'searching']
    );
  }

  if (!wantedBook && title) {
    wantedBook = queryOne<WantedBook>(
      'SELECT * FROM wanted_books WHERE LOWER(title) = LOWER(?) AND status IN (?, ?)',
      [title, 'wanted', 'searching']
    );
  }

  if (wantedBook) {
    execute(
      "UPDATE wanted_books SET status = 'acquired' WHERE id = ?",
      [wantedBook.id]
    );
    return rowToWantedBook({ ...wantedBook, status: 'acquired' });
  }

  return null;
}

// ============ Download Source Config Functions ============

/**
 * The columns of `download_source_config` that hold a secret and are therefore
 * stored encrypted: an account password, an API key, a proxy URL that can
 * carry `user:pass@`.
 */
const ENCRYPTED_SOURCE_COLUMNS = ['credentials', 'proxy_url'] as const;

/**
 * Hand a row back with its secrets in the clear, migrating any that are still
 * plaintext.
 *
 * Databases in the wild predate encryption, so both shapes have to be readable
 * and the plaintext one cannot be left where it is. Reading a plaintext value
 * therefore re-writes it encrypted, in place, before returning it — the caller
 * sees the same string either way, and the row is only ever migrated once.
 *
 * A value that is encrypted but will not open (the key file was lost or
 * replaced) is reported as null rather than thrown: the operator has to
 * re-enter their credentials, but nothing else about the app should break, and
 * the unreadable ciphertext is left alone in case the key comes back.
 */
function decodeDownloadSourceRow(row: DownloadSourceConfig): DownloadSourceConfig {
  const decoded = { ...row };

  for (const column of ENCRYPTED_SOURCE_COLUMNS) {
    const stored = row[column];
    if (stored == null || stored === '') continue;

    if (!isEncrypted(stored)) {
      // Written before this column was encrypted. Migrate on first read.
      try {
        execute(`UPDATE download_source_config SET ${column} = ? WHERE id = ?`, [
          encryptSecret(stored),
          row.id,
        ]);
      } catch (error) {
        console.warn(`Could not encrypt ${column} for download source ${row.source}:`, error);
      }
      decoded[column] = stored;
      continue;
    }

    const plaintext = decryptSecret(stored);
    if (plaintext === null) {
      console.warn(
        `Could not decrypt ${column} for download source ${row.source}. ` +
          `The key in the data directory looks different to the one it was written with.`
      );
    }
    decoded[column] = plaintext;
  }

  return decoded;
}

export function getDownloadSourceConfigs(): DownloadSourceConfig[] {
  return query<DownloadSourceConfig>('SELECT * FROM download_source_config').map(decodeDownloadSourceRow);
}

export function getDownloadSourceConfig(source: string): DownloadSourceConfig | null {
  const row = queryOne<DownloadSourceConfig>('SELECT * FROM download_source_config WHERE source = ?', [source]);
  return row ? decodeDownloadSourceRow(row) : null;
}

export function upsertDownloadSourceConfig(source: string, enabled: boolean, credentials?: object): void {
  const credentialsJson = credentials ? encryptSecret(JSON.stringify(credentials)) : null;
  execute(
    `INSERT INTO download_source_config (source, enabled, credentials, last_checked)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (source) DO UPDATE SET enabled = ?, credentials = ?, last_checked = CURRENT_TIMESTAMP`,
    [source, enabled ? 1 : 0, credentialsJson, enabled ? 1 : 0, credentialsJson]
  );
}

/**
 * Read the proxy and User-Agent a source's HTTP requests should use.
 *
 * Deliberately narrow: this is the only thing the HTTP layer needs from the
 * config row, and keeping it separate means a request path never has to hold
 * the source's credentials to make a request.
 */
export function getSourceNetworkSettings(source: string): SourceNetworkSettings {
  const config = getDownloadSourceConfig(source);
  return {
    proxyUrl: config?.proxy_url || null,
    userAgent: config?.user_agent || null,
  };
}

/**
 * Set (or clear, with null) a source's proxy and User-Agent.
 *
 * Leaves `enabled` and `credentials` alone. When there is no row yet, the one
 * this creates records the source's current effective enabled state, so
 * configuring a proxy never silently turns a source on or off.
 */
export function setSourceNetworkSettings(
  source: string,
  settings: { proxyUrl?: string | null; userAgent?: string | null }
): void {
  const existing = queryOne<{ id: number }>('SELECT id FROM download_source_config WHERE source = ?', [source]);

  const proxyUrl = settings.proxyUrl?.trim() ? encryptSecret(settings.proxyUrl.trim()) : null;
  const userAgent = settings.userAgent?.trim() || null;

  if (!existing) {
    execute(
      `INSERT INTO download_source_config (source, enabled, proxy_url, user_agent, last_checked)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [source, isSourceEnabled(source) ? 1 : 0, proxyUrl, userAgent]
    );
    return;
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  if (settings.proxyUrl !== undefined) { fields.push('proxy_url = ?'); values.push(proxyUrl); }
  if (settings.userAgent !== undefined) { fields.push('user_agent = ?'); values.push(userAgent); }
  if (fields.length === 0) return;

  values.push(existing.id);
  execute(`UPDATE download_source_config SET ${fields.join(', ')} WHERE id = ?`, values);
}

/**
 * Whether a download source may be used at all.
 *
 * Every source is off until someone ticks it on in Settings -> Download
 * sources: fetching files from zlibrary, annas, libgen or getcomics is a
 * choice the operator makes, not a default a fresh install should assume on
 * their behalf. An absent config row therefore means disabled, for every
 * source, and it is the only thing that gates the download handlers.
 */
export function isSourceEnabled(source: string): boolean {
  return getDownloadSourceConfig(source)?.enabled === 1;
}

// ============ Source Mirror Functions ============

/**
 * The mirror domains Shelvarr ships with, in preference order — the same
 * lists that used to be `LIBGEN_SOURCES`, `ANNAS_SOURCES` and `ZLIB_SOURCES`
 * in the download services.
 *
 * They are seed data, not runtime configuration: after the first run the
 * `source_mirrors` table is the only thing mirror selection reads. They stay
 * here as the last-resort answer for a caller that asks before the database
 * exists (a unit test, a probe during startup).
 */
export const DEFAULT_SOURCE_MIRRORS: Record<string, string[]> = {
  libgen: ['libgen.vg', 'libgen.la', 'libgen.bz', 'libgen.gl'],
  annas: ['annas-archive.gl', 'annas-archive.pk', 'annas-archive.gd'],
  zlibrary: ['z-library.sk', 'z-lib.gl'],
};

/** Sources that draw their domains from `source_mirrors`. */
export const MIRRORED_SOURCES = Object.keys(DEFAULT_SOURCE_MIRRORS);

/**
 * Normalise whatever an operator pasted into Settings into a bare hostname:
 * `https://LibGen.VG/index.php` -> `libgen.vg`. Returns null if what's left
 * isn't a plausible hostname.
 */
export function normaliseMirrorDomain(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;

  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const host = withoutScheme.split('/')[0]!.split('?')[0]!.split('#')[0]!;
  if (!host) return null;

  // Hostname with at least one dot, optionally a port. No credentials, no
  // spaces, no wildcards.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/.test(host)) {
    return null;
  }

  return host;
}

/** Every mirror row for a source (enabled or not), in priority order. */
export function getSourceMirrors(source?: string): SourceMirror[] {
  return source
    ? query<SourceMirror>(
        'SELECT * FROM source_mirrors WHERE source = ? ORDER BY priority ASC, id ASC',
        [source]
      )
    : query<SourceMirror>('SELECT * FROM source_mirrors ORDER BY source ASC, priority ASC, id ASC');
}

/** The mirrors a search or download may actually use, in priority order. */
export function getEnabledSourceMirrors(source: string): SourceMirror[] {
  return query<SourceMirror>(
    'SELECT * FROM source_mirrors WHERE source = ? AND enabled = 1 ORDER BY priority ASC, id ASC',
    [source]
  );
}

export function getSourceMirror(id: number): SourceMirror | null {
  return queryOne<SourceMirror>('SELECT * FROM source_mirrors WHERE id = ?', [id]);
}

/**
 * Add a mirror, appended after the ones already configured for that source.
 * Returns the existing row unchanged if the domain is already there, so
 * re-adding one is a no-op rather than an error.
 */
export function addSourceMirror(
  source: string,
  domain: string,
  addedBy: 'seed' | 'user' = 'user'
): SourceMirror {
  const existing = queryOne<SourceMirror>(
    'SELECT * FROM source_mirrors WHERE source = ? AND domain = ?',
    [source, domain]
  );
  if (existing) return existing;

  const next = queryOne<{ nextPriority: number }>(
    'SELECT COALESCE(MAX(priority), -1) + 1 AS nextPriority FROM source_mirrors WHERE source = ?',
    [source]
  );

  execute(
    'INSERT INTO source_mirrors (source, domain, priority, enabled, added_by) VALUES (?, ?, ?, 1, ?)',
    [source, domain, next?.nextPriority ?? 0, addedBy]
  );

  return queryOne<SourceMirror>(
    'SELECT * FROM source_mirrors WHERE source = ? AND domain = ?',
    [source, domain]
  )!;
}

export function setSourceMirrorEnabled(id: number, enabled: boolean): void {
  execute('UPDATE source_mirrors SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
}

export function deleteSourceMirror(id: number): void {
  const mirror = getSourceMirror(id);
  if (!mirror) return;

  execute('DELETE FROM source_mirrors WHERE id = ?', [id]);
  // The mirror's health row is keyed off the mirror, so it goes too.
  execute('DELETE FROM source_status_cache WHERE source = ?', [`${mirror.source}:${mirror.domain}`]);
}

/**
 * Move a mirror one place up or down its source's preference order, by
 * swapping priorities with its neighbour. Priorities are rewritten as a
 * dense 0..n-1 sequence first, so hand-edited or seeded gaps can't strand a
 * row.
 */
export function moveSourceMirror(id: number, direction: 'up' | 'down'): void {
  const mirror = getSourceMirror(id);
  if (!mirror) return;

  const ordered = getSourceMirrors(mirror.source);
  const index = ordered.findIndex((m) => m.id === id);
  const target = direction === 'up' ? index - 1 : index + 1;
  if (index === -1 || target < 0 || target >= ordered.length) return;

  const reordered = [...ordered];
  reordered[index] = ordered[target]!;
  reordered[target] = ordered[index]!;

  for (const [position, row] of reordered.entries()) {
    execute('UPDATE source_mirrors SET priority = ? WHERE id = ?', [position, row.id]);
  }
}

// ============ Source Status Cache Functions ============

export function getSourceStatusCache(): SourceStatusCache[] {
  return query<SourceStatusCache>('SELECT * FROM source_status_cache');
}

export function getSourceStatus(source: string): SourceStatusCache | null {
  return queryOne<SourceStatusCache>('SELECT * FROM source_status_cache WHERE source = ?', [source]);
}

export function updateSourceStatus(source: string, status: 'up' | 'down' | 'degraded' | 'unknown', responseTime?: number): void {
  execute(
    `INSERT INTO source_status_cache (source, status, response_time, last_updated)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (source) DO UPDATE SET status = ?, response_time = ?, last_updated = CURRENT_TIMESTAMP`,
    [source, status, responseTime || null, status, responseTime || null]
  );
}

export function isStatusCacheStale(maxAgeMinutes: number = 5): boolean {
  const result = queryOne<{ oldest: string }>(
    `SELECT MIN(last_updated) as oldest FROM source_status_cache`
  );
  if (!result?.oldest) return true;

  const lastUpdate = new Date(sqlTimeToIso(result.oldest));
  const now = new Date();
  const diffMinutes = (now.getTime() - lastUpdate.getTime()) / (1000 * 60);
  return diffMinutes > maxAgeMinutes;
}

// ============ Read Progress Functions ============

/**
 * The shelf read progress belongs to when there is nobody to attribute it to:
 * a server running with accounts switched off, or a request carrying the
 * legacy shared API key, which grants access but names no one.
 *
 * Real account ids come from an AUTOINCREMENT column and so start at 1, which
 * keeps this out of their way.
 */
export const SHARED_USER_ID = 0;

/** Coerce anything a caller might have to a usable progress owner. */
export function progressUserId(userId: number | null | undefined): number {
  return Number.isInteger(userId) && (userId as number) > 0 ? (userId as number) : SHARED_USER_ID;
}

export interface ReadProgressRow {
  id: number;
  book_id: number;
  user_id: number;
  page: number;
  completed: number;
  dismissed: number;
  created_at: string;
  updated_at: string;
}

export function getReadProgress(userId: number, bookId: number): ReadProgressRow | null {
  return queryOne<ReadProgressRow>(
    'SELECT * FROM read_progress WHERE book_id = ? AND user_id = ?',
    [bookId, progressUserId(userId)]
  );
}

export function upsertReadProgress(
  userId: number,
  bookId: number,
  page: number,
  completed: boolean
): void {
  execute(
    `INSERT INTO read_progress (book_id, user_id, page, completed, dismissed, updated_at)
     VALUES (?, ?, ?, ?, 0, CURRENT_TIMESTAMP)
     ON CONFLICT (book_id, user_id) DO UPDATE SET page = ?, completed = ?, dismissed = 0, updated_at = CURRENT_TIMESTAMP`,
    [bookId, progressUserId(userId), page, completed ? 1 : 0, page, completed ? 1 : 0]
  );
}

export function deleteReadProgress(userId: number, bookId: number): boolean {
  // "Delete" means dismiss from Currently Reading, not destroy the row.
  // Actual page position lives in epub_progression; this row is just a signal.
  // Setting dismissed=1 hides the book; upsertReadProgress clears it when
  // the user opens and reads the book again.
  execute(
    `INSERT INTO read_progress (book_id, user_id, page, completed, dismissed, updated_at)
     VALUES (?, ?, 0, 0, 1, CURRENT_TIMESTAMP)
     ON CONFLICT (book_id, user_id) DO UPDATE SET dismissed = 1, updated_at = CURRENT_TIMESTAMP`,
    [bookId, progressUserId(userId)]
  );
  return true;
}

/**
 * Hand every shared-shelf row to a real account.
 *
 * Called once, when the first admin is created: a server that has been
 * running without accounts has a shelf full of progress under
 * {@link SHARED_USER_ID}, and the person setting up accounts is the one who
 * put it there. Without this, switching accounts on would look like losing
 * every book you were partway through.
 *
 * Rows the account already owns win, so this can never clobber real progress
 * and is safe to call more than once. Returns how many rows moved.
 */
export function adoptSharedReadProgress(userId: number): number {
  const owner = progressUserId(userId);
  if (owner === SHARED_USER_ID) return 0;

  const database = getDb();
  let moved = 0;
  const txn = database.transaction(() => {
    const tables: Array<[string, string]> = [
      ['read_progress', 'book_id'],
      ['comic_read_progress', 'issue_id'],
      ['epub_progression', 'book_id'],
    ];
    for (const [table, key] of tables) {
      const extra = table === 'epub_progression' ? ' AND mine.device_id = shared.device_id' : '';
      const result = database
        .prepare(
          `UPDATE ${table} AS shared
              SET user_id = ?
            WHERE shared.user_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM ${table} AS mine
                 WHERE mine.user_id = ? AND mine.${key} = shared.${key}${extra}
              )`
        )
        .run(owner, SHARED_USER_ID, owner);
      moved += result.changes;
    }
  });
  txn();
  return moved;
}

// ============ Hardcover Reading Status (cached from the user's account) ============

export type HardcoverStatusLabel = 'want-to-read' | 'reading' | 'read' | 'dnf';

// Hardcover's status ids: 1=want to read, 2=currently reading, 3=read, 5=DNF.
export const HARDCOVER_STATUS_LABELS: Record<number, HardcoverStatusLabel> = {
  1: 'want-to-read',
  2: 'reading',
  3: 'read',
  5: 'dnf',
};

export function hardcoverStatusLabel(
  statusId: number | null | undefined
): HardcoverStatusLabel | null {
  if (statusId == null) return null;
  return HARDCOVER_STATUS_LABELS[statusId] ?? null;
}

export interface HardcoverStatusEntry {
  hardcoverId: string;
  statusId: number;
}

/**
 * Replace the cached Hardcover reading statuses with a fresh snapshot from the
 * user's account. Runs in a single transaction so readers never observe a
 * partially-synced table. Entries with unknown status ids are dropped.
 * Returns the number of statuses stored.
 */
export function replaceHardcoverStatuses(entries: HardcoverStatusEntry[]): number {
  const valid = entries.filter((e) => e.hardcoverId && HARDCOVER_STATUS_LABELS[e.statusId]);
  const database = getDb();
  const txn = database.transaction((rows: HardcoverStatusEntry[]) => {
    database.prepare('DELETE FROM hardcover_reading_status').run();
    const stmt = database.prepare(
      `INSERT INTO hardcover_reading_status (hardcover_id, status_id, synced_at)
       VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (hardcover_id) DO UPDATE SET
         status_id = excluded.status_id,
         synced_at = CURRENT_TIMESTAMP`
    );
    for (const row of rows) {
      stmt.run(String(row.hardcoverId), row.statusId);
    }
  });
  txn(valid);
  return valid.length;
}

// Shared join/filter: hardcover-tracked books at a given status that this
// person hasn't already started or finished reading locally. The Hardcover
// side is server-wide (one configured account), but the local progress that
// filters it is per-user, so the same status list narrows differently for
// each person. Parameters: status id, then user id.
const HARDCOVER_STATUS_FROM = `
  FROM books b
  JOIN hardcover_reading_status hs
    ON hs.hardcover_id = b.metadata_id AND b.metadata_source = 'hardcover'
  LEFT JOIN read_progress rp ON rp.book_id = b.id AND rp.user_id = ?
 WHERE hs.status_id = ?
   AND (rp.completed IS NULL OR rp.completed = 0)
   AND (rp.page IS NULL OR rp.page = 0)`;

function getBooksByHardcoverStatus<T>(
  userId: number,
  statusId: number,
  limit: number,
  offset: number
): T[] {
  return query<T>(
    `SELECT b.* ${HARDCOVER_STATUS_FROM}
      ORDER BY hs.synced_at DESC, b.title COLLATE NOCASE
      LIMIT ? OFFSET ?`,
    [progressUserId(userId), statusId, Math.max(1, limit), Math.max(0, offset)]
  );
}

function countBooksByHardcoverStatus(userId: number, statusId: number): number {
  const row = queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count ${HARDCOVER_STATUS_FROM}`,
    [progressUserId(userId), statusId]
  );
  return row?.count ?? 0;
}

/** The cached Hardcover status id for a Hardcover book id, or null if untracked. */
export function getHardcoverStatusId(hardcoverId: string): number | null {
  const row = queryOne<{ status_id: number }>(
    'SELECT status_id FROM hardcover_reading_status WHERE hardcover_id = ?',
    [hardcoverId]
  );
  return row?.status_id ?? null;
}

/** Books marked "want to read" on Hardcover that this person hasn't started. */
export function getWantToReadBooks<T = Record<string, unknown>>(
  userId: number,
  limit: number,
  offset: number
): T[] {
  return getBooksByHardcoverStatus<T>(userId, 1, limit, offset);
}

export function countWantToReadBooks(userId: number): number {
  return countBooksByHardcoverStatus(userId, 1);
}

/** Books marked "currently reading" on Hardcover with no local progress for this person. */
export function getHardcoverReadingBooks<T = Record<string, unknown>>(
  userId: number,
  limit: number,
  offset: number
): T[] {
  return getBooksByHardcoverStatus<T>(userId, 2, limit, offset);
}

export function countHardcoverReadingBooks(userId: number): number {
  return countBooksByHardcoverStatus(userId, 2);
}

export interface EpubProgressionRow {
  id: number;
  book_id: number;
  user_id: number;
  device_id: string;
  locator: string;
  progression: number;
  created_at: string;
  updated_at: string;
}

export function getEpubProgression(
  userId: number,
  bookId: number,
  deviceId: string = 'default'
): EpubProgressionRow | null {
  return queryOne<EpubProgressionRow>(
    'SELECT * FROM epub_progression WHERE book_id = ? AND user_id = ? AND device_id = ?',
    [bookId, progressUserId(userId), deviceId]
  );
}

// Latest progression across this person's devices — used when resuming on a
// device that hasn't recorded its own progress yet, so a reading position
// roams between someone's devices without roaming between people.
export function getLatestEpubProgression(userId: number, bookId: number): EpubProgressionRow | null {
  return queryOne<EpubProgressionRow>(
    'SELECT * FROM epub_progression WHERE book_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 1',
    [bookId, progressUserId(userId)]
  );
}

export function upsertEpubProgression(
  userId: number,
  bookId: number,
  deviceId: string,
  locator: string,
  progression: number
): void {
  execute(
    `INSERT INTO epub_progression (book_id, user_id, device_id, locator, progression, updated_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (book_id, user_id, device_id) DO UPDATE SET locator = ?, progression = ?, updated_at = CURRENT_TIMESTAMP`,
    [bookId, progressUserId(userId), deviceId, locator, progression, locator, progression]
  );
}

// ============ Reader Preferences (per user, NOT per device) ============

export interface ReaderPreferencesRow {
  user_id: number;
  preferences: string;
  created_at: string;
  updated_at: string;
}

/**
 * The raw preferences JSON for one person, or null if they have never changed
 * anything. Deliberately returns the string rather than parsing: what the
 * shape means is the reader's business, and the caller already has to cope
 * with keys from an older or newer client.
 */
export function getReaderPreferences(userId: number): ReaderPreferencesRow | null {
  return queryOne<ReaderPreferencesRow>(
    'SELECT * FROM reader_preferences WHERE user_id = ?',
    [progressUserId(userId)]
  );
}

export function setReaderPreferences(userId: number, preferences: string): void {
  execute(
    `INSERT INTO reader_preferences (user_id, preferences, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (user_id) DO UPDATE SET preferences = ?, updated_at = CURRENT_TIMESTAMP`,
    [progressUserId(userId), preferences, preferences]
  );
}

// ============ Reader Annotations (bookmarks and highlights) ============

export type ReaderAnnotationKind = 'bookmark' | 'highlight';

export interface ReaderAnnotationRow {
  id: number;
  book_id: number;
  user_id: number;
  kind: ReaderAnnotationKind;
  cfi: string;
  text: string | null;
  colour: string | null;
  created_at: string;
}

export function getReaderAnnotations(userId: number, bookId: number): ReaderAnnotationRow[] {
  return query<ReaderAnnotationRow>(
    'SELECT * FROM reader_annotations WHERE book_id = ? AND user_id = ? ORDER BY created_at ASC, id ASC',
    [bookId, progressUserId(userId)]
  );
}

/**
 * Add a bookmark or highlight, or return the one that is already there.
 *
 * Bookmarking the same spot twice is a slip, not an error — the UNIQUE index
 * absorbs it and the existing row comes back, so the caller can treat "added"
 * and "already had it" identically.
 */
export function addReaderAnnotation(
  userId: number,
  bookId: number,
  kind: ReaderAnnotationKind,
  cfi: string,
  text: string | null,
  colour: string | null
): ReaderAnnotationRow | null {
  const owner = progressUserId(userId);
  execute(
    `INSERT INTO reader_annotations (book_id, user_id, kind, cfi, text, colour)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (book_id, user_id, kind, cfi) DO UPDATE SET
       text = COALESCE(excluded.text, reader_annotations.text),
       colour = COALESCE(excluded.colour, reader_annotations.colour)`,
    [bookId, owner, kind, cfi, text, colour]
  );
  return queryOne<ReaderAnnotationRow>(
    'SELECT * FROM reader_annotations WHERE book_id = ? AND user_id = ? AND kind = ? AND cfi = ?',
    [bookId, owner, kind, cfi]
  );
}

/** Returns true if a row was actually removed — i.e. it existed and was theirs. */
export function deleteReaderAnnotation(userId: number, bookId: number, id: number): boolean {
  const result = execute(
    'DELETE FROM reader_annotations WHERE id = ? AND book_id = ? AND user_id = ?',
    [id, bookId, progressUserId(userId)]
  );
  return result.rowCount > 0;
}

// ============ Comic Read Progress Functions ============

export interface ComicReadProgressRow {
  id: number;
  issue_id: number;
  user_id: number;
  page: number;
  completed: number;
  total: number | null;
  created_at: string;
  updated_at: string;
}

export function getComicReadProgress(userId: number, issueId: number): ComicReadProgressRow | null {
  return queryOne<ComicReadProgressRow>(
    'SELECT * FROM comic_read_progress WHERE issue_id = ? AND user_id = ?',
    [issueId, progressUserId(userId)]
  );
}

export function upsertComicReadProgress(
  userId: number,
  issueId: number,
  page: number,
  completed: boolean,
  total?: number | null
): void {
  execute(
    `INSERT INTO comic_read_progress (issue_id, user_id, page, completed, total, updated_at)
     VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (issue_id, user_id) DO UPDATE SET page = ?, completed = ?, total = COALESCE(?, total), updated_at = CURRENT_TIMESTAMP`,
    [
      issueId,
      progressUserId(userId),
      page,
      completed ? 1 : 0,
      total ?? null,
      page,
      completed ? 1 : 0,
      total ?? null,
    ]
  );
}

export function deleteComicReadProgress(userId: number, issueId: number): boolean {
  const result = execute('DELETE FROM comic_read_progress WHERE issue_id = ? AND user_id = ?', [
    issueId,
    progressUserId(userId),
  ]);
  return result.rowCount > 0;
}

export interface ComicIssueProgress {
  issueId: number;
  page: number;
  completed: boolean;
  total: number | null;
  updatedAt: string;
}

/** One person's read progress for every tracked issue of a volume. */
export function getComicReadProgressForVolume(
  userId: number,
  volumeId: number
): ComicIssueProgress[] {
  const rows = query<{
    issue_id: number;
    page: number;
    completed: number;
    total: number | null;
    updated_at: string;
  }>(
    `SELECT crp.issue_id, crp.page, crp.completed, crp.total, crp.updated_at
       FROM comic_read_progress crp
       JOIN comic_issues ci ON ci.id = crp.issue_id
      WHERE ci.volume_id = ? AND crp.user_id = ?`,
    [volumeId, progressUserId(userId)]
  );
  return rows.map((r) => ({
    issueId: r.issue_id,
    page: r.page,
    completed: Boolean(r.completed),
    total: r.total,
    updatedAt: sqlTimeToIso(r.updated_at),
  }));
}

/**
 * Which of these volumes this person has read right through: every issue the
 * volume has, finished.
 *
 * Completeness is derived rather than stored, so it stays true by itself: when
 * a new issue lands the volume stops being complete until that issue is read
 * too, and no one has to remember to clear a flag. A volume with no issues is
 * never complete.
 *
 * Pass `volumeIds` to ask about a known set; omit it to scan the library.
 */
export function getReadComicVolumeIds(userId: number, volumeIds?: number[]): Set<number> {
  const conditions = ['ci.deleted_at IS NULL'];
  const params: unknown[] = [progressUserId(userId)];

  if (volumeIds !== undefined) {
    if (volumeIds.length === 0) return new Set();
    conditions.push(`ci.volume_id IN (${volumeIds.map(() => '?').join(', ')})`);
    params.push(...volumeIds);
  }

  const rows = query<{ volume_id: number }>(
    `SELECT ci.volume_id AS volume_id
       FROM comic_issues ci
       JOIN comics c ON c.id = ci.volume_id AND c.deleted_at IS NULL
       LEFT JOIN comic_read_progress crp ON crp.issue_id = ci.id AND crp.user_id = ?
      WHERE ${conditions.join(' AND ')}
      GROUP BY ci.volume_id
     HAVING SUM(CASE WHEN crp.completed = 1 THEN 1 ELSE 0 END) = COUNT(*)`,
    params
  );
  return new Set(rows.map((r) => r.volume_id));
}

/** Whether this person has finished every issue of one volume. */
export function isComicVolumeRead(userId: number, volumeId: number): boolean {
  return getReadComicVolumeIds(userId, [volumeId]).has(volumeId);
}

export interface InProgressComic {
  volume: ComicVolumeSummary;
  issueId: number;
  issueNumber: string | null;
  page: number;
  total: number | null;
  updatedAt: string;
}

/**
 * Volumes with at least one issue this person has partially read (not
 * completed), most recently read first. One entry per volume, carrying the volume's most
 * recently touched in-progress issue so the reader can resume it.
 */
export function getInProgressComics(userId: number, limit: number): InProgressComic[] {
  const capped = Math.max(1, Math.min(100, limit));
  const owner = progressUserId(userId);
  const rows = query<
    ComicRow & {
      crp_issue_id: number;
      crp_page: number;
      crp_total: number | null;
      crp_updated_at: string;
      issue_number: string | null;
    }
  >(
    `SELECT c.*,
            crp.issue_id AS crp_issue_id,
            crp.page AS crp_page,
            crp.total AS crp_total,
            crp.updated_at AS crp_updated_at,
            ci.issue_number AS issue_number
       FROM comic_read_progress crp
       JOIN comic_issues ci ON ci.id = crp.issue_id AND ci.deleted_at IS NULL
       JOIN comics c ON c.id = ci.volume_id AND c.deleted_at IS NULL
      WHERE crp.user_id = ? AND crp.completed = 0 AND crp.page > 0
        AND crp.updated_at = (
          SELECT MAX(crp2.updated_at)
            FROM comic_read_progress crp2
            JOIN comic_issues ci2 ON ci2.id = crp2.issue_id AND ci2.deleted_at IS NULL
           WHERE ci2.volume_id = c.id AND crp2.user_id = crp.user_id
             AND crp2.completed = 0 AND crp2.page > 0
        )
      GROUP BY c.id
      ORDER BY crp.updated_at DESC
      LIMIT ?`,
    [owner, capped]
  );
  return rows.map((r) => ({
    volume: rowToVolume(r),
    issueId: r.crp_issue_id,
    issueNumber: r.issue_number,
    page: r.crp_page,
    total: r.crp_total,
    updatedAt: sqlTimeToIso(r.crp_updated_at),
  }));
}

export interface NextUpComic {
  volume: ComicVolumeSummary;
  /** The next unread, downloaded issue the reader should open. */
  issueId: number;
  issueNumber: string | null;
  /** When the volume's most recent issue was finished (drives ordering). */
  updatedAt: string;
}

/**
 * Volumes where this person has finished at least one issue and a later, unread
 * *next* issue (by issue number) exists — whether or not it is downloaded yet,
 * so the reader can jump in and grab it. Excludes volumes with an issue
 * currently in progress — those live in {@link getInProgressComics}.
 * One entry per volume, most-recently-finished first.
 */
export function getNextUpComics(userId: number, limit: number): NextUpComic[] {
  const capped = Math.max(1, Math.min(100, limit));
  const owner = progressUserId(userId);
  const rows = query<
    ComicRow & {
      nu_issue_id: number;
      nu_issue_number: string | null;
      last_done_at: string;
    }
  >(
    `SELECT c.*,
            ci.id AS nu_issue_id,
            ci.issue_number AS nu_issue_number,
            done.last_done_at AS last_done_at
       FROM comic_issues ci
       JOIN comics c ON c.id = ci.volume_id AND c.deleted_at IS NULL
       JOIN (
         SELECT ci2.volume_id AS volume_id,
                MAX(ci2.calculated_issue_number) AS max_done,
                MAX(crp2.updated_at) AS last_done_at
           FROM comic_read_progress crp2
           JOIN comic_issues ci2 ON ci2.id = crp2.issue_id AND ci2.deleted_at IS NULL
          WHERE crp2.user_id = ? AND crp2.completed = 1
          GROUP BY ci2.volume_id
       ) done ON done.volume_id = ci.volume_id
       LEFT JOIN comic_read_progress crp ON crp.issue_id = ci.id AND crp.user_id = ?
      WHERE ci.deleted_at IS NULL
        AND ci.calculated_issue_number > done.max_done
        AND (crp.completed IS NULL OR crp.completed = 0)
        AND ci.volume_id NOT IN (
          SELECT ci3.volume_id
            FROM comic_read_progress crp3
            JOIN comic_issues ci3 ON ci3.id = crp3.issue_id AND ci3.deleted_at IS NULL
           WHERE crp3.user_id = ? AND crp3.completed = 0 AND crp3.page > 0
        )
        AND ci.calculated_issue_number = (
          SELECT MIN(ci4.calculated_issue_number)
            FROM comic_issues ci4
            LEFT JOIN comic_read_progress crp4 ON crp4.issue_id = ci4.id AND crp4.user_id = ?
           WHERE ci4.volume_id = ci.volume_id
             AND ci4.deleted_at IS NULL
             AND ci4.calculated_issue_number > done.max_done
             AND (crp4.completed IS NULL OR crp4.completed = 0)
        )
      GROUP BY c.id
      ORDER BY done.last_done_at DESC
      LIMIT ?`,
    [owner, owner, owner, owner, capped]
  );
  return rows.map((r) => ({
    volume: rowToVolume(r),
    issueId: r.nu_issue_id,
    issueNumber: r.nu_issue_number,
    updatedAt: sqlTimeToIso(r.last_done_at),
  }));
}

/**
 * Books that are the next unread entry in a series this person is partway
 * through, judged only against their own progress:
 * at least one book in the series is finished, no book in the series is
 * currently in progress, and a later-numbered unread book exists. Returns the
 * raw book rows (one per series, most-recently-finished first) for the caller
 * to map into API shapes; use {@link countNextUpBooks} for the total.
 */
export function getNextUpBooks<T = Record<string, unknown>>(
  userId: number,
  limit: number,
  offset: number
): T[] {
  const owner = progressUserId(userId);
  return query<T>(
    `SELECT b.*
       FROM books b
       JOIN (
         SELECT b2.series_name AS series_name,
                MAX(b2.series_number) AS max_done,
                MAX(rp2.updated_at) AS last_done_at
           FROM books b2
           JOIN read_progress rp2 ON rp2.book_id = b2.id AND rp2.user_id = ?
          WHERE rp2.completed = 1 AND b2.series_name IS NOT NULL AND b2.series_number IS NOT NULL
          GROUP BY b2.series_name
       ) done ON done.series_name = b.series_name
       LEFT JOIN read_progress rp ON rp.book_id = b.id AND rp.user_id = ?
      WHERE b.series_number > done.max_done
        AND (rp.completed IS NULL OR rp.completed = 0)
        AND b.series_name NOT IN (
          SELECT b3.series_name
            FROM books b3
            JOIN read_progress rp3 ON rp3.book_id = b3.id AND rp3.user_id = ?
           WHERE rp3.completed = 0 AND rp3.page > 0 AND b3.series_name IS NOT NULL
        )
        AND b.series_number = (
          SELECT MIN(b4.series_number)
            FROM books b4
            LEFT JOIN read_progress rp4 ON rp4.book_id = b4.id AND rp4.user_id = ?
           WHERE b4.series_name = b.series_name
             AND b4.series_number > done.max_done
             AND (rp4.completed IS NULL OR rp4.completed = 0)
        )
      GROUP BY b.series_name
      ORDER BY done.last_done_at DESC
      LIMIT ? OFFSET ?`,
    [owner, owner, owner, owner, Math.max(1, limit), Math.max(0, offset)]
  );
}

/** Total number of series with a "next up" book (see {@link getNextUpBooks}). */
export function countNextUpBooks(userId: number): number {
  const owner = progressUserId(userId);
  const row = queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM (
       SELECT b.series_name
         FROM books b
         JOIN (
           SELECT b2.series_name AS series_name, MAX(b2.series_number) AS max_done
             FROM books b2
             JOIN read_progress rp2 ON rp2.book_id = b2.id AND rp2.user_id = ?
            WHERE rp2.completed = 1 AND b2.series_name IS NOT NULL AND b2.series_number IS NOT NULL
            GROUP BY b2.series_name
         ) done ON done.series_name = b.series_name
         LEFT JOIN read_progress rp ON rp.book_id = b.id AND rp.user_id = ?
        WHERE b.series_number > done.max_done
          AND (rp.completed IS NULL OR rp.completed = 0)
          AND b.series_name NOT IN (
            SELECT b3.series_name
              FROM books b3
              JOIN read_progress rp3 ON rp3.book_id = b3.id AND rp3.user_id = ?
             WHERE rp3.completed = 0 AND rp3.page > 0 AND b3.series_name IS NOT NULL
          )
        GROUP BY b.series_name
     )`,
    [owner, owner, owner]
  );
  return row?.count ?? 0;
}

// ============ Comics Cache Functions ============

interface ComicRow {
  id: number;
  comicvine_id: number | null;
  title: string;
  year: number | null;
  publisher: string | null;
  volume_number: number | null;
  description: string | null;
  monitored: number;
  monitor_new_issues: number;
  folder: string | null;
  issue_count: number | null;
  issue_count_monitored: number | null;
  issues_downloaded: number | null;
  issues_downloaded_monitored: number | null;
  total_size: number | null;
  special_version: string | null;
  special_version_locked: number | null;
  site_url: string | null;
  root_folder: number | null;
  volume_folder: string | null;
  general_files: string | null;
  cached_at: string;
  updated_at: string;
  slug: string | null;
  detail_cached_at: string | null;
  deleted_at: string | null;
  file_count?: number;
}

interface ComicIssueRow {
  id: number;
  volume_id: number;
  comicvine_id: number | null;
  issue_number: string | null;
  calculated_issue_number: number | null;
  title: string | null;
  date: string | null;
  description: string | null;
  monitored: number;
  files: string | null;
  cached_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function rowToVolume(row: ComicRow): ComicVolumeSummary {
  return {
    id: row.id,
    // Rows read before the slug backfill ran would have none; falling back to
    // the id keeps every /comics/<...> link resolvable either way.
    slug: row.slug || String(row.id),
    comicvine_id: row.comicvine_id ?? 0,
    title: row.title,
    year: row.year,
    publisher: row.publisher,
    volume_number: row.volume_number ?? 0,
    description: row.description ?? '',
    monitored: Boolean(row.monitored),
    monitor_new_issues: Boolean(row.monitor_new_issues),
    folder: row.folder ?? '',
    issue_count: row.issue_count ?? 0,
    issue_count_monitored: row.issue_count_monitored ?? 0,
    issues_downloaded: row.issues_downloaded ?? 0,
    issues_downloaded_monitored: row.issues_downloaded_monitored ?? 0,
    total_size: row.total_size,
    files_on_disk: row.file_count ?? 0,
  };
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function rowToIssue(row: ComicIssueRow): ComicIssueSummary {
  return {
    id: row.id,
    volume_id: row.volume_id,
    comicvine_id: row.comicvine_id ?? 0,
    issue_number: row.issue_number ?? '',
    calculated_issue_number: row.calculated_issue_number ?? 0,
    title: row.title,
    date: row.date,
    description: row.description ?? '',
    monitored: Boolean(row.monitored),
    files: parseJson<ComicFileRef[]>(row.files, []),
  };
}

function rowToVolumeDetail(row: ComicRow, issues: ComicIssueSummary[]): ComicVolumeDetail {
  return {
    ...rowToVolume(row),
    special_version: row.special_version,
    special_version_locked: Boolean(row.special_version_locked),
    site_url: row.site_url ?? '',
    root_folder: row.root_folder ?? 0,
    volume_folder: row.volume_folder ?? '',
    issues,
    general_files: parseJson<ComicGeneralFile[]>(row.general_files, []),
  };
}

// region Comic slugs

/** Is any volume other than `exceptId` already using this slug? */
function comicSlugIsTaken(slug: string, exceptId?: number): boolean {
  const row = queryOne<{ id: number }>(
    'SELECT id FROM comics WHERE slug = ? AND id IS NOT ?',
    [slug, exceptId ?? null]
  );
  return row !== null;
}

/**
 * Give a volume a slug if it does not have one, and return it.
 *
 * Called after every write that can create a volume. Existing slugs are never
 * regenerated: a metadata refresh may rewrite the title, and links people have
 * already saved must keep resolving.
 */
export function ensureComicSlug(volumeId: number): string {
  const row = queryOne<{ slug: string | null; title: string; year: number | null }>(
    'SELECT slug, title, year FROM comics WHERE id = ?',
    [volumeId]
  );
  if (!row) return String(volumeId);
  if (row.slug) return row.slug;

  const slug = uniqueComicSlug({ title: row.title, year: row.year }, (candidate) =>
    comicSlugIsTaken(candidate, volumeId)
  );
  execute('UPDATE comics SET slug = ? WHERE id = ?', [slug, volumeId]);
  return slug;
}

/** The volume a `/comics/<slug>` URL refers to, or null if there is none. */
export function getComicIdBySlug(slug: string): number | null {
  const row = queryOne<{ id: number }>(
    'SELECT id FROM comics WHERE slug = ? AND deleted_at IS NULL',
    [slug]
  );
  return row?.id ?? null;
}

/** A volume's slug, for building its canonical URL. */
export function getComicSlug(volumeId: number): string | null {
  const row = queryOne<{ slug: string | null }>('SELECT slug FROM comics WHERE id = ?', [
    volumeId,
  ]);
  if (!row) return null;
  return row.slug || String(volumeId);
}

/**
 * Slugs for a batch of volumes, for lists that link out by id.
 *
 * Removed volumes are left out rather than given a link that 404s, so a
 * missing entry also answers "is this volume still in the library?".
 */
export function getComicSlugs(volumeIds: number[]): Map<number, string> {
  const slugs = new Map<number, string>();
  if (volumeIds.length === 0) return slugs;

  const placeholders = volumeIds.map(() => '?').join(', ');
  const rows = query<{ id: number; slug: string | null }>(
    `SELECT id, slug FROM comics WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
    volumeIds
  );
  for (const row of rows) slugs.set(row.id, row.slug || String(row.id));
  return slugs;
}

// endregion

export function getCachedComic(id: number): ComicVolumeSummary | null {
  const row = queryOne<ComicRow>(
    'SELECT * FROM comics WHERE id = ? AND deleted_at IS NULL',
    [id]
  );
  return row ? rowToVolume(row) : null;
}

/**
 * A volume Shelvarr does not manage, as far as it knows it.
 *
 * The issue list is whatever has been cached; it can legitimately be empty for
 * a volume that was only ever mirrored as a summary. The volume itself is
 * still returned, because refusing to would leave a row that the library list
 * happily shows with no page behind it.
 */
export function getCachedComicDetail(id: number): ComicVolumeDetail | null {
  const row = queryOne<ComicRow>(
    'SELECT * FROM comics WHERE id = ? AND deleted_at IS NULL',
    [id]
  );
  if (!row) return null;
  const issueRows = query<ComicIssueRow>(
    'SELECT * FROM comic_issues WHERE volume_id = ? AND deleted_at IS NULL ORDER BY calculated_issue_number',
    [id]
  );
  return rowToVolumeDetail(row, issueRows.map(rowToIssue));
}

export function getCachedComics(): ComicVolumeSummary[] {
  const rows = query<ComicRow>(
    'SELECT * FROM comics WHERE deleted_at IS NULL ORDER BY title'
  );
  return rows.map(rowToVolume);
}

export type ComicListSort =
  | 'title'
  | 'year'
  | 'volume_number'
  | 'recently_added'
  | 'publisher';

/**
 * The comic library as the UI wants it: every volume Shelvarr knows about,
 * managed or not yet migrated, filtered and sorted in the database.
 */
export function listComicVolumes(
  options: { search?: string; sort?: ComicListSort; unmatchedOnly?: boolean } = {}
): Array<ComicVolumeSummary & { managed: boolean }> {
  const conditions = ['deleted_at IS NULL'];
  const params: unknown[] = [];

  if (options.search) {
    conditions.push('(title LIKE ? OR publisher LIKE ?)');
    const pattern = `%${options.search}%`;
    params.push(pattern, pattern);
  }

  if (options.unmatchedOnly) {
    conditions.push('comicvine_id IS NULL AND managed = 1');
  }

  const orderBy: Record<ComicListSort, string> = {
    title: 'title COLLATE NOCASE ASC',
    year: 'year DESC, title COLLATE NOCASE ASC',
    volume_number: 'volume_number ASC, title COLLATE NOCASE ASC',
    recently_added: 'id DESC',
    publisher: 'publisher COLLATE NOCASE ASC, title COLLATE NOCASE ASC',
  };

  const rows = query<ComicRow & { managed: number }>(
    `SELECT c.*,
        (SELECT COUNT(*) FROM comic_files WHERE volume_id = c.id) AS file_count
      FROM comics c
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderBy[options.sort ?? 'title']}`,
    params
  );

  return rows.map((row) => ({ ...rowToVolume(row), managed: row.managed === 1 }));
}

export function upsertComicVolume(volume: ComicVolumeSummary): void {
  execute(
    `INSERT INTO comics (
      id, comicvine_id, title, year, publisher, volume_number, description,
      monitored, monitor_new_issues, folder,
      issue_count, issue_count_monitored, issues_downloaded, issues_downloaded_monitored,
      total_size, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, NULL)
    ON CONFLICT (id) DO UPDATE SET
      comicvine_id = excluded.comicvine_id,
      title = excluded.title,
      year = excluded.year,
      publisher = excluded.publisher,
      volume_number = excluded.volume_number,
      description = excluded.description,
      monitored = excluded.monitored,
      monitor_new_issues = excluded.monitor_new_issues,
      folder = excluded.folder,
      issue_count = excluded.issue_count,
      issue_count_monitored = excluded.issue_count_monitored,
      issues_downloaded = excluded.issues_downloaded,
      issues_downloaded_monitored = excluded.issues_downloaded_monitored,
      total_size = excluded.total_size,
      updated_at = CURRENT_TIMESTAMP,
      deleted_at = NULL
    WHERE comics.managed = 0`,
    [
      volume.id,
      volume.comicvine_id,
      volume.title,
      volume.year,
      volume.publisher,
      volume.volume_number,
      volume.description,
      volume.monitored ? 1 : 0,
      volume.monitor_new_issues ? 1 : 0,
      volume.folder,
      volume.issue_count,
      volume.issue_count_monitored,
      volume.issues_downloaded,
      volume.issues_downloaded_monitored,
      volume.total_size,
    ]
  );
  ensureComicSlug(volume.id);
}

/** Ids of volumes Shelvarr owns, which a mirror import must never touch. */
function managedVolumeIds(): Set<number> {
  return new Set(
    query<{ id: number }>('SELECT id FROM comics WHERE managed = 1').map((row) => row.id)
  );
}

export function upsertComicVolumes(volumes: ComicVolumeSummary[]): void {
  const database = getDb();
  const managed = managedVolumeIds();
  const txn = database.transaction((items: ComicVolumeSummary[]) => {
    for (const v of items) {
      // A volume Shelvarr manages is its own; an id collision with an
      // imported mirror must not let it be overwritten.
      if (managed.has(v.id)) continue;
      upsertComicVolume(v);
    }
  });
  txn(volumes);
}

export function upsertComicDetail(detail: ComicVolumeDetail): void {
  if (isComicVolumeManaged(detail.id)) return;

  const database = getDb();
  const txn = database.transaction(() => {
    execute(
      `INSERT INTO comics (
        id, comicvine_id, title, year, publisher, volume_number, description,
        monitored, monitor_new_issues, folder,
        issue_count, issue_count_monitored, issues_downloaded, issues_downloaded_monitored,
        total_size, special_version, special_version_locked, site_url, root_folder, volume_folder,
        general_files, updated_at, detail_cached_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL)
      ON CONFLICT (id) DO UPDATE SET
        comicvine_id = excluded.comicvine_id,
        title = excluded.title,
        year = excluded.year,
        publisher = excluded.publisher,
        volume_number = excluded.volume_number,
        description = excluded.description,
        monitored = excluded.monitored,
        monitor_new_issues = excluded.monitor_new_issues,
        folder = excluded.folder,
        issue_count = excluded.issue_count,
        issue_count_monitored = excluded.issue_count_monitored,
        issues_downloaded = excluded.issues_downloaded,
        issues_downloaded_monitored = excluded.issues_downloaded_monitored,
        total_size = excluded.total_size,
        special_version = excluded.special_version,
        special_version_locked = excluded.special_version_locked,
        site_url = excluded.site_url,
        root_folder = excluded.root_folder,
        volume_folder = excluded.volume_folder,
        general_files = excluded.general_files,
        updated_at = CURRENT_TIMESTAMP,
        detail_cached_at = CURRENT_TIMESTAMP,
        deleted_at = NULL
      WHERE comics.managed = 0`,
      [
        detail.id,
        detail.comicvine_id,
        detail.title,
        detail.year,
        detail.publisher,
        detail.volume_number,
        detail.description,
        detail.monitored ? 1 : 0,
        detail.monitor_new_issues ? 1 : 0,
        detail.folder,
        detail.issue_count,
        detail.issue_count_monitored,
        detail.issues_downloaded,
        detail.issues_downloaded_monitored,
        detail.total_size,
        detail.special_version,
        detail.special_version_locked ? 1 : 0,
        detail.site_url,
        detail.root_folder,
        detail.volume_folder,
        JSON.stringify(detail.general_files ?? []),
      ]
    );

    const incomingIds = new Set<number>();
    for (const issue of detail.issues) {
      incomingIds.add(issue.id);
      upsertComicIssue(issue);
    }
    const existing = query<{ id: number }>(
      'SELECT id FROM comic_issues WHERE volume_id = ? AND deleted_at IS NULL',
      [detail.id]
    );
    for (const { id } of existing) {
      if (!incomingIds.has(id)) {
        execute(
          'UPDATE comic_issues SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [id]
        );
      }
    }

    ensureComicSlug(detail.id);
  });
  txn();
}

export function upsertComicIssue(issue: ComicIssueSummary): void {
  execute(
    `INSERT INTO comic_issues (
      id, volume_id, comicvine_id, issue_number, calculated_issue_number,
      title, date, description, monitored, files, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, NULL)
    ON CONFLICT (id) DO UPDATE SET
      volume_id = excluded.volume_id,
      comicvine_id = excluded.comicvine_id,
      issue_number = excluded.issue_number,
      calculated_issue_number = excluded.calculated_issue_number,
      title = excluded.title,
      date = excluded.date,
      description = excluded.description,
      monitored = excluded.monitored,
      files = excluded.files,
      updated_at = CURRENT_TIMESTAMP,
      deleted_at = NULL`,
    [
      issue.id,
      issue.volume_id,
      issue.comicvine_id,
      issue.issue_number,
      issue.calculated_issue_number,
      issue.title,
      issue.date,
      issue.description,
      issue.monitored ? 1 : 0,
      JSON.stringify(issue.files ?? []),
    ]
  );
}

export function softDeleteComic(id: number): void {
  execute(
    'UPDATE comics SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL',
    [id]
  );
  execute(
    'UPDATE comic_issues SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE volume_id = ? AND deleted_at IS NULL',
    [id]
  );
}

export function isComicDetailStale(id: number, maxAgeMinutes: number): boolean {
  const row = queryOne<{ detail_cached_at: string | null }>(
    'SELECT detail_cached_at FROM comics WHERE id = ?',
    [id]
  );
  if (!row?.detail_cached_at) return true;
  const cachedAt = new Date(sqlTimeToIso(row.detail_cached_at));
  const diffMinutes = (Date.now() - cachedAt.getTime()) / 60000;
  return diffMinutes > maxAgeMinutes;
}

// ============ Sync Query Functions ============

export interface SyncChangesSince {
  comics: Record<string, unknown>[];
  comic_issues: Record<string, unknown>[];
  books: Record<string, unknown>[];
  now: string;
}

/**
 * Return all rows with updated_at > since for each synced table.
 * Pass `null` to return every row (first-time sync). Soft-deleted rows
 * are included so the client can tombstone them locally.
 *
 * Rows go out as stored, timestamps included: the client keeps a mirror of
 * these tables, so it wants what the columns hold rather than the ISO an API
 * response would carry. The cursor is the exception — it is handed back to us
 * as `since`, so it is normalised to the stored format before it is compared
 * against `updated_at`. Left as ISO it would compare 'T' against ' ' and, since
 * 'T' sorts higher, silently skip every row stamped in the same second.
 *
 * The comparison is `>=` rather than `>` because the two sides have different
 * precision: the cursor is taken to the millisecond, but CURRENT_TIMESTAMP only
 * records whole seconds. A row written later in the same second as the cursor
 * stores a value equal to it, and a strict `>` would drop that row forever.
 * Including the boundary second instead re-sends at most one second of rows,
 * which the client applies idempotently.
 */
export function getSyncChangesSince(since: string | null): SyncChangesSince {
  const sinceSqlTime = since === null ? null : isoToSqlTime(since);
  const sinceClause = sinceSqlTime ? 'WHERE updated_at >= ?' : '';
  const params = sinceSqlTime ? [sinceSqlTime] : [];

  const comics = query<Record<string, unknown>>(
    `SELECT * FROM comics ${sinceClause} ORDER BY updated_at`,
    params
  );
  const comic_issues = query<Record<string, unknown>>(
    `SELECT * FROM comic_issues ${sinceClause} ORDER BY updated_at`,
    params
  );
  const books = query<Record<string, unknown>>(
    `SELECT * FROM books ${sinceClause} ORDER BY updated_at`,
    params
  );

  const nowRow = queryOne<{ now: string }>(
    `SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now`
  );

  return {
    comics,
    comic_issues,
    books,
    now: nowRow?.now ?? new Date().toISOString(),
  };
}

// ============ Full-Text Search ============

/**
 * Escape a user search query for safe use as an FTS5 MATCH expression.
 * Splits on whitespace, quotes each token, and appends a `*` so partial
 * typing matches (e.g. "sup" matches "superman"). Empty input yields "".
 */
export function buildFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["']/g, ''))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"*`).join(' ');
}

export interface BookSearchRow {
  id: number;
  title: string | null;
  authors: string | null;
  series_name: string | null;
  cover_url: string | null;
}

export function searchBooksFts(raw: string, limit = 20): BookSearchRow[] {
  const match = buildFtsQuery(raw);
  if (!match) return [];
  return query<BookSearchRow>(
    `SELECT b.id, b.title, b.authors, b.series_name, b.cover_url
       FROM books_fts f
       JOIN books b ON b.id = f.rowid
      WHERE f.books_fts MATCH ?
        AND b.deleted_at IS NULL
      ORDER BY rank
      LIMIT ?`,
    [match, limit]
  );
}

export interface ComicSearchRow {
  id: number;
  slug: string;
  title: string;
  year: number | null;
  publisher: string | null;
}

export function searchComicsFts(raw: string, limit = 20): ComicSearchRow[] {
  const match = buildFtsQuery(raw);
  if (!match) return [];
  return query<ComicSearchRow>(
    `SELECT c.id, COALESCE(NULLIF(c.slug, ''), CAST(c.id AS TEXT)) AS slug,
            c.title, c.year, c.publisher
       FROM comics_fts f
       JOIN comics c ON c.id = f.rowid
      WHERE f.comics_fts MATCH ?
        AND c.deleted_at IS NULL
      ORDER BY rank
      LIMIT ?`,
    [match, limit]
  );
}

// ---------------------------------------------------------------------------
// Comic acquisition: download queue, history, blocklist
// ---------------------------------------------------------------------------

interface ComicDownloadRow {
  id: number;
  volume_id: number;
  issue_id: number | null;
  covered_issues: string | null;
  host: string;
  download_link: string;
  web_link: string | null;
  web_title: string | null;
  web_sub_title: string | null;
  filename_body: string | null;
  alternate_links: string | null;
  state: string;
  progress: number;
  size: number | null;
  attempts: number;
  file_path: string | null;
  error: string | null;
  failure_reason: string | null;
  heartbeat_at: string | null;
  created_at: string;
  completed_at: string | null;
}

function rowToComicDownload(row: ComicDownloadRow): ComicDownload {
  let coveredIssues: IssueNumber = null;
  if (row.covered_issues) {
    try {
      coveredIssues = JSON.parse(row.covered_issues) as IssueNumber;
    } catch {
      coveredIssues = null;
    }
  }

  let alternateLinks: ComicDownloadLink[] = [];
  if (row.alternate_links) {
    try {
      const parsed = JSON.parse(row.alternate_links) as ComicDownloadLink[];
      if (Array.isArray(parsed)) alternateLinks = parsed;
    } catch {
      alternateLinks = [];
    }
  }

  return {
    id: row.id,
    volumeId: row.volume_id,
    issueId: row.issue_id,
    coveredIssues,
    host: row.host as DownloadHost,
    downloadLink: row.download_link,
    webLink: row.web_link,
    webTitle: row.web_title,
    webSubTitle: row.web_sub_title,
    filenameBody: row.filename_body,
    alternateLinks,
    state: row.state as ComicDownloadState,
    progress: row.progress,
    size: row.size,
    attempts: row.attempts ?? 0,
    error: row.error,
    failureReason: (row.failure_reason as ComicDownloadFailureReason | null) ?? null,
    heartbeatAt: sqlTimeToIso(row.heartbeat_at),
    createdAt: sqlTimeToIso(row.created_at),
    completedAt: sqlTimeToIso(row.completed_at),
  };
}

export interface AddComicDownloadInput {
  volumeId: number;
  issueId?: number | null;
  coveredIssues?: IssueNumber;
  host: DownloadHost;
  downloadLink: string;
  webLink?: string | null;
  webTitle?: string | null;
  webSubTitle?: string | null;
  filenameBody?: string | null;
  /** Fallbacks for the same issues, tried in order if the first link dies. */
  alternateLinks?: ComicDownloadLink[];
}

/** Queue a download. Returns the created row. */
export function addComicDownload(input: AddComicDownloadInput): ComicDownload {
  const row = insertReturning<ComicDownloadRow>(
    `INSERT INTO comic_downloads
       (volume_id, issue_id, covered_issues, host, download_link,
        web_link, web_title, web_sub_title, filename_body, alternate_links, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
     RETURNING *`,
    [
      input.volumeId,
      input.issueId ?? null,
      input.coveredIssues === undefined || input.coveredIssues === null
        ? null
        : JSON.stringify(input.coveredIssues),
      input.host,
      input.downloadLink,
      input.webLink ?? null,
      input.webTitle ?? null,
      input.webSubTitle ?? null,
      input.filenameBody ?? null,
      input.alternateLinks?.length ? JSON.stringify(input.alternateLinks) : null,
    ]
  );
  if (!row) throw new Error('Failed to create comic download');
  return rowToComicDownload(row);
}

export function getComicDownload(id: number): ComicDownload | null {
  const row = queryOne<ComicDownloadRow>('SELECT * FROM comic_downloads WHERE id = ?', [id]);
  return row ? rowToComicDownload(row) : null;
}

/** A download still on its way: not yet finished, failed or cancelled. */
const ACTIVE_DOWNLOAD_STATES = ['queued', 'downloading', 'importing'] as const;

export function getComicDownloads(options: { state?: ComicDownloadState; volumeId?: number; limit?: number } = {}): ComicDownload[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.state) {
    conditions.push('state = ?');
    params.push(options.state);
  }
  if (options.volumeId !== undefined) {
    conditions.push('volume_id = ?');
    params.push(options.volumeId);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(options.limit ?? 100);

  return query<ComicDownloadRow>(
    `SELECT * FROM comic_downloads ${where} ORDER BY id ASC LIMIT ?`,
    params
  ).map(rowToComicDownload);
}

/**
 * How many downloads are in flight for each of these volumes, so a grid can
 * mark the ones that are still filling up. One query covers a whole page.
 */
export function getActiveComicDownloadCounts(
  volumeIds: number[]
): Map<number, { queued: number; downloading: number }> {
  if (volumeIds.length === 0) return new Map();
  const rows = query<{ volume_id: number; queued: number; downloading: number }>(
    `SELECT volume_id,
        SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
        SUM(CASE WHEN state IN ('downloading', 'importing') THEN 1 ELSE 0 END) AS downloading
      FROM comic_downloads
      WHERE state IN (${ACTIVE_DOWNLOAD_STATES.map(() => '?').join(', ')})
        AND volume_id IN (${volumeIds.map(() => '?').join(', ')})
      GROUP BY volume_id`,
    [...ACTIVE_DOWNLOAD_STATES, ...volumeIds]
  );
  return new Map(rows.map((r) => [r.volume_id, { queued: r.queued, downloading: r.downloading }]));
}

/** Whether a link is already queued or running — avoids duplicate downloads. */
export function isComicDownloadActive(downloadLink: string): boolean {
  const row = queryOne<{ count: number }>(
    `SELECT COUNT(*) as count FROM comic_downloads
      WHERE download_link = ? AND state IN ('queued', 'downloading', 'importing')`,
    [downloadLink]
  );
  return (row?.count ?? 0) > 0;
}

/**
 * Where a completed download of this link filed its file, if one did — so the
 * same release isn't fetched a second time over a copy already on disk.
 */
export function completedComicDownloadFile(downloadLink: string): string | null {
  const row = queryOne<{ file_path: string }>(
    `SELECT file_path FROM comic_downloads
      WHERE download_link = ? AND state = 'completed' AND file_path IS NOT NULL
      ORDER BY id DESC LIMIT 1`,
    [downloadLink]
  );
  return row?.file_path ?? null;
}

export function updateComicDownloadProgress(id: number, progress: number, size: number | null): void {
  execute(
    `UPDATE comic_downloads
        SET progress = ?, size = COALESCE(?, size), heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [progress, size, id]
  );
}

/**
 * Move a download to a new state.
 *
 * `error` and `filePath` are merged — passing neither leaves what is there.
 * `failureReason` is not: it only ever describes the failure the row is in
 * right now, so anything other than a failure clears it.
 */
export function setComicDownloadState(
  id: number,
  state: ComicDownloadState,
  extra: {
    error?: string | null;
    filePath?: string | null;
    failureReason?: ComicDownloadFailureReason | null;
  } = {}
): void {
  const terminal = state === 'completed' || state === 'failed' || state === 'cancelled';
  execute(
    `UPDATE comic_downloads
        SET state = ?,
            error = COALESCE(?, error),
            file_path = COALESCE(?, file_path),
            failure_reason = ?,
            heartbeat_at = CURRENT_TIMESTAMP,
            completed_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE completed_at END
      WHERE id = ?`,
    [
      state,
      extra.error ?? null,
      extra.filePath ?? null,
      state === 'failed' ? extra.failureReason ?? null : null,
      terminal ? 1 : 0,
      id,
    ]
  );
}

/**
 * Mark a download as being tried, counting the attempt.
 *
 * The count is what stops a host that keeps rate-limiting us from being
 * retried forever; it is returned so the caller can act on the limit.
 */
export function startComicDownloadAttempt(id: number): number {
  execute(
    `UPDATE comic_downloads
        SET state = 'downloading', attempts = attempts + 1, error = NULL,
            failure_reason = NULL, heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [id]
  );
  const row = queryOne<{ attempts: number }>(
    'SELECT attempts FROM comic_downloads WHERE id = ?',
    [id]
  );
  return row?.attempts ?? 0;
}

/**
 * Put a download back in the queue rather than failing it — for a host that is
 * only temporarily refusing us. Any partial file is left alone so the retry
 * resumes rather than starting over.
 */
export function deferComicDownload(id: number, error: string): void {
  execute(
    `UPDATE comic_downloads
        SET state = 'queued', error = ?, failure_reason = NULL, completed_at = NULL,
            heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [error, id]
  );
}

/**
 * Point a download at one of its alternates, dropping the links tried so far.
 * Progress resets because the new link is a different file on disk.
 */
export function switchComicDownloadLink(
  id: number,
  next: ComicDownloadLink,
  remaining: ComicDownloadLink[]
): void {
  execute(
    `UPDATE comic_downloads
        SET host = ?, download_link = ?, alternate_links = ?, progress = 0, size = NULL,
            heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [next.host, next.link, remaining.length ? JSON.stringify(remaining) : null, id]
  );
}

/**
 * Claim downloads that were left mid-flight when a process stopped.
 *
 * A live download stamps `heartbeat_at` as it goes — on every state change and
 * every progress checkpoint — so anything non-terminal whose heartbeat has
 * gone cold has nobody driving it. The claim is the same UPDATE that finds
 * them, so two server processes sweeping at once cannot both take a row: the
 * loser's subquery no longer matches once the winner's stamp lands.
 *
 * `staleMinutes` must stay above the longest rate-limit backoff, or a download
 * quietly waiting out a host would be claimed from under the process that is
 * already going to retry it.
 */
export function claimStalledComicDownloads(
  staleMinutes: number,
  limit = 25
): ComicDownload[] {
  const rows = getDb()
    .prepare(
      `UPDATE comic_downloads
          SET state = 'queued', heartbeat_at = CURRENT_TIMESTAMP
        WHERE id IN (
          SELECT id FROM comic_downloads
           WHERE state IN ('queued', 'downloading', 'importing')
             AND (heartbeat_at IS NULL
                  OR heartbeat_at <= datetime('now', ?))
           ORDER BY id ASC
           LIMIT ?
        )
        RETURNING *`
    )
    .all(`-${staleMinutes} minutes`, limit) as ComicDownloadRow[];

  return rows.map(rowToComicDownload);
}

/**
 * Put a download back to the start: state, progress and attempts cleared, so
 * it can be driven again from scratch. Alternates already tried are gone, so
 * this retries whatever link the row currently points at.
 */
export function resetComicDownloadForRetry(id: number): void {
  execute(
    `UPDATE comic_downloads
        SET state = 'queued', progress = 0, attempts = 0, error = NULL,
            failure_reason = NULL, file_path = NULL, completed_at = NULL,
            heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [id]
  );
}

export function deleteComicDownload(id: number): boolean {
  return execute('DELETE FROM comic_downloads WHERE id = ?', [id]).rowCount > 0;
}

export interface ComicDownloadHistoryEntry {
  volumeId: number | null;
  issueId?: number | null;
  webLink?: string | null;
  webTitle?: string | null;
  webSubTitle?: string | null;
  fileTitle?: string | null;
  host?: DownloadHost | null;
  success: boolean;
  /** Why it failed, on a failure — same vocabulary as the download row. */
  failureReason?: ComicDownloadFailureReason | null;
}

export function addComicDownloadHistory(entry: ComicDownloadHistoryEntry): void {
  execute(
    `INSERT INTO comic_download_history
       (volume_id, issue_id, web_link, web_title, web_sub_title, file_title, host, success,
        failure_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.volumeId,
      entry.issueId ?? null,
      entry.webLink ?? null,
      entry.webTitle ?? null,
      entry.webSubTitle ?? null,
      entry.fileTitle ?? null,
      entry.host ?? null,
      entry.success ? 1 : 0,
      entry.success ? null : entry.failureReason ?? null,
    ]
  );
}

export function getComicDownloadHistory(limit = 50, volumeId?: number): Array<Record<string, unknown>> {
  const where = volumeId !== undefined ? 'WHERE volume_id = ?' : '';
  const params: unknown[] = volumeId !== undefined ? [volumeId, limit] : [limit];
  return query(
    `SELECT * FROM comic_download_history ${where} ORDER BY downloaded_at DESC, id DESC LIMIT ?`,
    params
  );
}

interface ComicBlocklistRow {
  id: number;
  volume_id: number | null;
  issue_id: number | null;
  web_link: string | null;
  web_title: string | null;
  web_sub_title: string | null;
  download_link: string;
  host: string | null;
  reason: string;
  added_at: string;
}

function rowToBlocklistEntry(row: ComicBlocklistRow): ComicBlocklistEntry {
  return {
    id: row.id,
    volumeId: row.volume_id,
    issueId: row.issue_id,
    webLink: row.web_link,
    webTitle: row.web_title,
    webSubTitle: row.web_sub_title,
    downloadLink: row.download_link,
    host: row.host as DownloadHost | null,
    reason: row.reason as BlocklistReason,
    addedAt: sqlTimeToIso(row.added_at),
  };
}

export interface AddComicBlocklistInput {
  downloadLink: string;
  reason: BlocklistReason;
  volumeId?: number | null;
  issueId?: number | null;
  webLink?: string | null;
  webTitle?: string | null;
  webSubTitle?: string | null;
  host?: DownloadHost | null;
}

/** Blocklist a link. Re-blocklisting an existing link refreshes its reason. */
export function addToComicBlocklist(input: AddComicBlocklistInput): void {
  execute(
    `INSERT INTO comic_blocklist
       (volume_id, issue_id, web_link, web_title, web_sub_title, download_link, host, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(download_link) DO UPDATE SET
       reason = excluded.reason,
       added_at = CURRENT_TIMESTAMP`,
    [
      input.volumeId ?? null,
      input.issueId ?? null,
      input.webLink ?? null,
      input.webTitle ?? null,
      input.webSubTitle ?? null,
      input.downloadLink,
      input.host ?? null,
      input.reason,
    ]
  );
}

export function comicBlocklistContains(downloadLink: string): boolean {
  const row = queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM comic_blocklist WHERE download_link = ?',
    [downloadLink]
  );
  return (row?.count ?? 0) > 0;
}

export function getComicBlocklist(limit = 100): ComicBlocklistEntry[] {
  return query<ComicBlocklistRow>(
    'SELECT * FROM comic_blocklist ORDER BY added_at DESC, id DESC LIMIT ?',
    [limit]
  ).map(rowToBlocklistEntry);
}

export function removeFromComicBlocklist(id: number): boolean {
  return execute('DELETE FROM comic_blocklist WHERE id = ?', [id]).rowCount > 0;
}

/**
 * Drop every blocklist entry belonging to one GetComics article — the article
 * itself (blocklisted as "no-working-links") and each of its buttons.
 *
 * The blocklist is a cache of "this was dead once", and a dead link is often
 * only dead for a while: a host that was rate-limiting, a mirror that came
 * back, or — as happened here — a local failure that looked like a dead link
 * from the inside. Picking a release by hand is someone saying they don't
 * believe the cache, so the cache goes.
 */
export function removeComicBlocklistForPost(postLink: string): number {
  return execute(
    'DELETE FROM comic_blocklist WHERE download_link = ? OR web_link = ?',
    [postLink, postLink]
  ).rowCount;
}

export function clearComicBlocklist(): number {
  return execute('DELETE FROM comic_blocklist', []).rowCount;
}

// ---------------------------------------------------------------------------
// Book acquisition: download queue, history, blocklist
//
// Mirrors the comic acquisition helpers above, shaped for a single-file book
// download instead of a comic volume's issues. Deliberately a smaller set
// than the comic side: no stalled-download sweeping yet (that is a later
// card) — just enough to give a book download a persistent row instead of
// living only inside one task's memory, plus (E2-3) a pool of alternate
// mirrors to fall through on a mid-stream failure.
// ---------------------------------------------------------------------------

interface BookDownloadRow {
  id: number;
  book_id: number | null;
  wanted_book_id: number | null;
  library_id: number;
  source: string;
  title: string;
  author: string | null;
  extension: string;
  download_url: string;
  md5: string | null;
  alternate_links: string | null;
  state: string;
  progress: number;
  size: number | null;
  attempts: number;
  file_path: string | null;
  error: string | null;
  heartbeat_at: string | null;
  created_at: string;
  completed_at: string | null;
}

function rowToBookDownload(row: BookDownloadRow): BookDownload {
  let alternateLinks: BookDownloadLink[] = [];
  if (row.alternate_links) {
    try {
      const parsed = JSON.parse(row.alternate_links) as BookDownloadLink[];
      if (Array.isArray(parsed)) alternateLinks = parsed;
    } catch {
      alternateLinks = [];
    }
  }

  return {
    id: row.id,
    bookId: row.book_id,
    wantedBookId: row.wanted_book_id,
    libraryId: row.library_id,
    source: row.source as BookDownloadSource,
    title: row.title,
    author: row.author,
    extension: row.extension,
    downloadUrl: row.download_url,
    md5: row.md5,
    alternateLinks,
    state: row.state as BookDownloadState,
    progress: row.progress,
    size: row.size,
    attempts: row.attempts ?? 0,
    filePath: row.file_path,
    error: row.error,
    heartbeatAt: sqlTimeToIso(row.heartbeat_at),
    createdAt: sqlTimeToIso(row.created_at),
    completedAt: sqlTimeToIso(row.completed_at),
  };
}

export interface AddBookDownloadInput {
  wantedBookId?: number | null;
  libraryId: number;
  source: BookDownloadSource;
  title: string;
  author?: string | null;
  extension: string;
  downloadUrl: string;
  /** Only libgen/annas identify a file by hash. */
  md5?: string | null;
  /** Other resolved mirrors for the same file, tried in order on failure. */
  alternateLinks?: BookDownloadLink[];
}

/** Queue a download. Returns the created row. */
export function addBookDownload(input: AddBookDownloadInput): BookDownload {
  const row = insertReturning<BookDownloadRow>(
    `INSERT INTO book_downloads
       (wanted_book_id, library_id, source, title, author, extension, download_url, md5, alternate_links, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
     RETURNING *`,
    [
      input.wantedBookId ?? null,
      input.libraryId,
      input.source,
      input.title,
      input.author ?? null,
      input.extension,
      input.downloadUrl,
      input.md5 ?? null,
      input.alternateLinks?.length ? JSON.stringify(input.alternateLinks) : null,
    ]
  );
  if (!row) throw new Error('Failed to create book download');
  return rowToBookDownload(row);
}

export function getBookDownload(id: number): BookDownload | null {
  const row = queryOne<BookDownloadRow>('SELECT * FROM book_downloads WHERE id = ?', [id]);
  return row ? rowToBookDownload(row) : null;
}

export function getBookDownloads(
  options: { state?: BookDownloadState; libraryId?: number; limit?: number } = {}
): BookDownload[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.state) {
    conditions.push('state = ?');
    params.push(options.state);
  }
  if (options.libraryId !== undefined) {
    conditions.push('library_id = ?');
    params.push(options.libraryId);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(options.limit ?? 100);

  return query<BookDownloadRow>(
    `SELECT * FROM book_downloads ${where} ORDER BY id ASC LIMIT ?`,
    params
  ).map(rowToBookDownload);
}

export function updateBookDownloadProgress(id: number, progress: number, size: number | null): void {
  execute(
    `UPDATE book_downloads
        SET progress = ?, size = COALESCE(?, size), heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [progress, size, id]
  );
}

export function setBookDownloadState(
  id: number,
  state: BookDownloadState,
  extra: { error?: string | null; filePath?: string | null; bookId?: number | null } = {}
): void {
  const terminal = state === 'completed' || state === 'failed' || state === 'cancelled';
  execute(
    `UPDATE book_downloads
        SET state = ?,
            error = COALESCE(?, error),
            file_path = COALESCE(?, file_path),
            book_id = COALESCE(?, book_id),
            heartbeat_at = CURRENT_TIMESTAMP,
            completed_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE completed_at END
      WHERE id = ?`,
    [state, extra.error ?? null, extra.filePath ?? null, extra.bookId ?? null, terminal ? 1 : 0, id]
  );
}

/**
 * Persist the pool of alternate mirrors left to try for a book download —
 * called once up front with everything `resolveLibgenDownload` found besides
 * the chosen link, and again each time a mid-stream failure moves on to the
 * next one (E2-3).
 *
 * Progress and size reset because a different mirror is a different file
 * transfer, even though it's the same book — same reasoning as
 * `switchComicDownloadLink`. Unlike that function, there is no separate
 * "current mirror" column to update: nothing yet reads which specific link a
 * book download is on (that's the `/downloads` page, E2-5), so only the
 * remaining pool is stored.
 */
export function switchBookDownloadLink(id: number, remaining: BookDownloadLink[]): void {
  execute(
    `UPDATE book_downloads
        SET alternate_links = ?, progress = 0, size = NULL,
            heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [remaining.length ? JSON.stringify(remaining) : null, id]
  );
}

/** How many downloads are queued or running right now, per library kind. */
export function countActiveDownloads(): { books: number; comics: number } {
  const placeholders = ACTIVE_DOWNLOAD_STATES.map(() => '?').join(', ');
  const count = (table: 'book_downloads' | 'comic_downloads') =>
    queryOne<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${table} WHERE state IN (${placeholders})`,
      [...ACTIVE_DOWNLOAD_STATES]
    )?.count ?? 0;
  return { books: count('book_downloads'), comics: count('comic_downloads') };
}

export interface BookDownloadHistoryEntry {
  wantedBookId?: number | null;
  libraryId?: number | null;
  source?: BookDownloadSource | null;
  title?: string | null;
  author?: string | null;
  downloadUrl?: string | null;
  success: boolean;
}

export function addBookDownloadHistory(entry: BookDownloadHistoryEntry): void {
  execute(
    `INSERT INTO book_download_history
       (wanted_book_id, library_id, source, title, author, download_url, success)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.wantedBookId ?? null,
      entry.libraryId ?? null,
      entry.source ?? null,
      entry.title ?? null,
      entry.author ?? null,
      entry.downloadUrl ?? null,
      entry.success ? 1 : 0,
    ]
  );
}

/** Mirrors `getComicDownloadHistory`, filtered by library instead of volume. */
export function getBookDownloadHistory(limit = 50, libraryId?: number): Array<Record<string, unknown>> {
  const where = libraryId !== undefined ? 'WHERE library_id = ?' : '';
  const params: unknown[] = libraryId !== undefined ? [libraryId, limit] : [limit];
  return query(
    `SELECT * FROM book_download_history ${where} ORDER BY downloaded_at DESC, id DESC LIMIT ?`,
    params
  );
}

/**
 * Claim book downloads that were left mid-flight when a process stopped.
 *
 * Mirrors `claimStalledComicDownloads`: the claim is the same UPDATE that
 * finds the rows, so two server processes sweeping at once cannot both take
 * one — the loser's subquery no longer matches once the winner's heartbeat
 * stamp lands.
 *
 * `queued` is claimable, same as comics. It is tempting to leave it out on
 * the grounds that `downloadHandler` creates a row and moves it straight to
 * `downloading` in one invocation, so nothing ever waits in `queued` — but
 * two paths do exactly that, and both park the row before the task that
 * drives it exists:
 *
 *   - `retryBookDownload` resets the row to `queued`, then enqueues a
 *     separate `download` task.
 *   - this very function parks what it claims in `queued`, then
 *     `bookResumeHandler` enqueues the task.
 *
 * A plain `download` task carries no `not_before`, and
 * `rebuildRetryQueueFromDatabase` only rebuilds pending tasks that have one.
 * So a restart in that gap drops the task and strands the row in `queued`
 * with nothing left to drive it — permanently, if this sweep cannot see it.
 *
 * Claiming `queued` is safe because `heartbeat_at` defaults to
 * CURRENT_TIMESTAMP on insert: a genuinely fresh row is not stale for
 * `staleMinutes`, by which time its task has long since taken it.
 */
export function claimStalledBookDownloads(
  staleMinutes: number,
  limit = 25
): BookDownload[] {
  const rows = getDb()
    .prepare(
      `UPDATE book_downloads
          SET state = 'queued', heartbeat_at = CURRENT_TIMESTAMP
        WHERE id IN (
          SELECT id FROM book_downloads
           WHERE state IN ('queued', 'downloading', 'importing')
             AND (heartbeat_at IS NULL
                  OR heartbeat_at <= datetime('now', ?))
           ORDER BY id ASC
           LIMIT ?
        )
        RETURNING *`
    )
    .all(`-${staleMinutes} minutes`, limit) as BookDownloadRow[];

  return rows.map(rowToBookDownload);
}

/**
 * Put a download back to the start: state, progress and attempts cleared, so
 * it can be driven again from scratch. Mirrors `resetComicDownloadForRetry`.
 */
export function resetBookDownloadForRetry(id: number): void {
  execute(
    `UPDATE book_downloads
        SET state = 'queued', progress = 0, attempts = 0, error = NULL,
            file_path = NULL, completed_at = NULL, heartbeat_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [id]
  );
}

export function deleteBookDownload(id: number): boolean {
  return execute('DELETE FROM book_downloads WHERE id = ?', [id]).rowCount > 0;
}

export interface AddBookBlocklistInput {
  downloadUrl: string;
  reason: BlocklistReason;
  wantedBookId?: number | null;
  libraryId?: number | null;
  title?: string | null;
  author?: string | null;
  source?: BookDownloadSource | null;
}

/** Blocklist a link. Re-blocklisting an existing link refreshes its reason. */
export function addToBookBlocklist(input: AddBookBlocklistInput): void {
  execute(
    `INSERT INTO book_blocklist
       (wanted_book_id, library_id, title, author, source, download_url, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(download_url) DO UPDATE SET
       reason = excluded.reason,
       added_at = CURRENT_TIMESTAMP`,
    [
      input.wantedBookId ?? null,
      input.libraryId ?? null,
      input.title ?? null,
      input.author ?? null,
      input.source ?? null,
      input.downloadUrl,
      input.reason,
    ]
  );
}

export function bookBlocklistContains(downloadUrl: string): boolean {
  const row = queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM book_blocklist WHERE download_url = ?',
    [downloadUrl]
  );
  return (row?.count ?? 0) > 0;
}

interface BookBlocklistRow {
  id: number;
  wanted_book_id: number | null;
  library_id: number | null;
  title: string | null;
  author: string | null;
  source: string | null;
  download_url: string;
  reason: string;
  added_at: string;
}

function rowToBookBlocklistEntry(row: BookBlocklistRow): BookBlocklistEntry {
  return {
    id: row.id,
    downloadUrl: row.download_url,
    reason: row.reason as BlocklistReason,
    wantedBookId: row.wanted_book_id,
    libraryId: row.library_id,
    title: row.title,
    author: row.author,
    source: row.source as BookDownloadSource | null,
    addedAt: sqlTimeToIso(row.added_at),
  };
}

export function getBookBlocklist(limit = 100): BookBlocklistEntry[] {
  return query<BookBlocklistRow>(
    'SELECT * FROM book_blocklist ORDER BY added_at DESC, id DESC LIMIT ?',
    [limit]
  ).map(rowToBookBlocklistEntry);
}

export function removeFromBookBlocklist(id: number): boolean {
  return execute('DELETE FROM book_blocklist WHERE id = ?', [id]).rowCount > 0;
}

/**
 * The volume and its issues in the shape the GetComics matcher wants.
 *
 * "Does this issue have a file?" comes from `comic_issue_files` for volumes
 * Shelvarr manages, and from the mirrored `comic_issues.files` JSON for ones
 * not yet migrated — the two never apply to the same volume.
 */
export function getComicVolumeForMatching(volumeId: number): {
  volume: {
    id: number;
    title: string;
    altTitle: string | null;
    year: number | null;
    volumeNumber: number | null;
    specialVersion: string | null;
    monitored: boolean;
    folder: string | null;
  };
  issues: Array<{
    id: number;
    calculatedIssueNumber: number;
    year: number | null;
    monitored: boolean;
    hasFile: boolean;
  }>;
} | null {
  const volumeRow = queryOne<{
    id: number;
    title: string;
    alt_title: string | null;
    year: number | null;
    volume_number: number | null;
    special_version: string | null;
    monitored: number;
    folder: string | null;
    managed: number;
  }>(
    `SELECT id, title, alt_title, year, volume_number, special_version,
            monitored, folder, managed
       FROM comics WHERE id = ? AND deleted_at IS NULL`,
    [volumeId]
  );
  if (!volumeRow) return null;

  const issueRows = query<{
    id: number;
    calculated_issue_number: number | null;
    date: string | null;
    monitored: number;
    files: string | null;
    linked_files: number;
  }>(
    `SELECT i.id, i.calculated_issue_number, i.date, i.monitored, i.files,
            (SELECT COUNT(*) FROM comic_issue_files f WHERE f.issue_id = i.id)
              AS linked_files
       FROM comic_issues i
      WHERE i.volume_id = ? AND i.deleted_at IS NULL
      ORDER BY i.calculated_issue_number ASC`,
    [volumeId]
  );

  const managed = volumeRow.managed === 1;

  return {
    volume: {
      id: volumeRow.id,
      title: volumeRow.title,
      altTitle: volumeRow.alt_title,
      year: volumeRow.year,
      volumeNumber: volumeRow.volume_number,
      specialVersion: volumeRow.special_version,
      monitored: volumeRow.monitored === 1,
      folder: volumeRow.folder,
    },
    issues: issueRows
      .filter((row) => row.calculated_issue_number !== null)
      .map((row) => {
        let hasFile = row.linked_files > 0;
        if (!managed && row.files) {
          try {
            hasFile = (JSON.parse(row.files) as unknown[]).length > 0;
          } catch {
            hasFile = false;
          }
        }
        const year = row.date ? parseInt(row.date.slice(0, 4), 10) : null;
        return {
          id: row.id,
          calculatedIssueNumber: row.calculated_issue_number as number,
          year: year !== null && Number.isFinite(year) ? year : null,
          monitored: row.monitored === 1,
          hasFile,
        };
      }),
  };
}

// ---------------------------------------------------------------------------
// Comic library ownership: root folders, managed volumes, files
// ---------------------------------------------------------------------------

const ROOT_FOLDER_SELECT = `
  SELECT r.id, l.id AS libraryId, l.path
    FROM comic_root_folders r
    JOIN libraries l ON l.id = r.library_id`;

export function getComicRootFolders(): ComicRootFolder[] {
  return query<ComicRootFolder>(`${ROOT_FOLDER_SELECT} ORDER BY l.path ASC`);
}

export function getComicRootFolder(id: number): ComicRootFolder | null {
  return queryOne<ComicRootFolder>(`${ROOT_FOLDER_SELECT} WHERE r.id = ?`, [id]);
}

/** The root folder a comic library owns, if it has been given one yet. */
export function getComicRootFolderForLibrary(libraryId: number): ComicRootFolder | null {
  return queryOne<ComicRootFolder>(`${ROOT_FOLDER_SELECT} WHERE l.id = ?`, [libraryId]);
}

/**
 * Add a root folder, creating the comic library that owns it if the path is
 * new. Adding one that already exists returns the existing row.
 */
export function addComicRootFolder(path: string, name?: string): ComicRootFolder {
  const normalised = path.replace(/\/+$/, '') || '/';

  const library = queryOne<{ id: number; type: string }>(
    'SELECT id, type FROM libraries WHERE path = ?',
    [normalised]
  );
  if (library && library.type !== 'comic') {
    throw new Error(`A book library already uses ${normalised}`);
  }

  const libraryId =
    library?.id ??
    insertReturning<{ id: number }>(
      "INSERT INTO libraries (name, path, type) VALUES (?, ?, 'comic') RETURNING id",
      [name?.trim() || libraryNameForPath(normalised), normalised]
    )?.id;
  if (libraryId === undefined) throw new Error(`Failed to add comic library ${normalised}`);

  const existing = getComicRootFolderForLibrary(libraryId);
  if (existing) return existing;

  const row = insertReturning<{ id: number }>(
    'INSERT INTO comic_root_folders (library_id, path) VALUES (?, ?) RETURNING id',
    [libraryId, normalised]
  );
  if (!row) throw new Error(`Failed to add comic root folder ${normalised}`);
  return { id: row.id, libraryId, path: normalised };
}

/** Removes the library too — the root folder is what makes it a comic library. */
export function deleteComicRootFolder(id: number): boolean {
  return (
    execute(
      'DELETE FROM libraries WHERE id = (SELECT library_id FROM comic_root_folders WHERE id = ?)',
      [id]
    ).rowCount > 0
  );
}

/** How many volumes still point at a root folder — checked before removing it. */
export function countVolumesInRootFolder(id: number): number {
  const row = queryOne<{ count: number }>(
    'SELECT COUNT(*) as count FROM comics WHERE root_folder_id = ? AND deleted_at IS NULL',
    [id]
  );
  return row?.count ?? 0;
}

interface ComicVolumeRow {
  id: number;
  comicvine_id: number | null;
  title: string;
  alt_title: string | null;
  year: number | null;
  volume_number: number | null;
  publisher: string | null;
  description: string | null;
  site_url: string | null;
  monitored: number;
  monitor_new_issues: number;
  root_folder_id: number | null;
  folder: string | null;
  custom_folder: number;
  special_version: string | null;
  special_version_locked: number;
  last_cv_fetch: number;
}

function rowToComicVolume(row: ComicVolumeRow): ComicVolume {
  return {
    id: row.id,
    comicvineId: row.comicvine_id ?? 0,
    title: row.title,
    altTitle: row.alt_title,
    year: row.year,
    volumeNumber: row.volume_number ?? 1,
    publisher: row.publisher,
    description: row.description ?? '',
    siteUrl: row.site_url,
    monitored: row.monitored === 1,
    monitorNewIssues: row.monitor_new_issues === 1,
    rootFolderId: row.root_folder_id,
    folder: row.folder,
    customFolder: row.custom_folder === 1,
    specialVersion: row.special_version as ComicVolume['specialVersion'],
    specialVersionLocked: row.special_version_locked === 1,
    lastCvFetch: row.last_cv_fetch,
  };
}

const VOLUME_COLUMNS = `
  id, comicvine_id, title, alt_title, year, volume_number, publisher,
  description, site_url, monitored, monitor_new_issues, root_folder_id,
  folder, custom_folder, special_version, special_version_locked, last_cv_fetch
`;

export function getComicVolume(id: number): ComicVolume | null {
  const row = queryOne<ComicVolumeRow>(
    `SELECT ${VOLUME_COLUMNS} FROM comics WHERE id = ? AND deleted_at IS NULL`,
    [id]
  );
  return row ? rowToComicVolume(row) : null;
}

/** Volumes Shelvarr owns outright (as opposed to un-migrated mirrors). */
export function getManagedComicVolumes(): ComicVolume[] {
  return query<ComicVolumeRow>(
    `SELECT ${VOLUME_COLUMNS} FROM comics
      WHERE managed = 1 AND deleted_at IS NULL
      ORDER BY title ASC`
  ).map(rowToComicVolume);
}

export function isComicVolumeManaged(id: number): boolean {
  const row = queryOne<{ managed: number }>('SELECT managed FROM comics WHERE id = ?', [id]);
  return row?.managed === 1;
}

/** Look a volume up by ComicVine id — used to spot duplicates when adding. */
export function getComicVolumeByComicvineId(comicvineId: number): ComicVolume | null {
  const row = queryOne<ComicVolumeRow>(
    `SELECT ${VOLUME_COLUMNS} FROM comics
      WHERE comicvine_id = ? AND deleted_at IS NULL`,
    [comicvineId]
  );
  return row ? rowToComicVolume(row) : null;
}

/** A volume that already holds a folder, and enough of it to offer as a match. */
export interface ComicFolderOwner {
  id: number;
  folder: string;
  comicvineId: number;
  /** False for a volume still mirrored from a previous manager. */
  managed: boolean;
  title: string;
  year: number | null;
  publisher: string | null;
  volumeNumber: number;
  issueCount: number;
}

/**
 * Every volume that claims a folder, with the match it already carries.
 *
 * Two jobs, both about not doing work twice. A library import uses it to
 * recognise a folder it has already seen — the old manager's ComicVine match
 * is a fact, and its title and year came from ComicVine in the first place, so
 * there is nothing to guess at and nothing to look up. And adding a volume
 * uses it to find the row that already holds a folder, so a folder can never
 * end up with two volumes fighting over its files.
 */
export function getComicVolumeFolders(): ComicFolderOwner[] {
  return query<{
    id: number;
    folder: string;
    comicvine_id: number;
    managed: number;
    title: string;
    year: number | null;
    publisher: string | null;
    volume_number: number | null;
    issue_count: number | null;
  }>(
    `SELECT id, folder, comicvine_id, managed, title, year, publisher,
            volume_number, issue_count
       FROM comics
      WHERE deleted_at IS NULL
        AND folder IS NOT NULL AND folder != '' AND comicvine_id IS NOT NULL`
  ).map((row) => ({
    id: row.id,
    folder: row.folder,
    comicvineId: row.comicvine_id,
    managed: row.managed === 1,
    title: row.title,
    year: row.year,
    publisher: row.publisher,
    volumeNumber: row.volume_number ?? 1,
    issueCount: row.issue_count ?? 0,
  }));
}

/** A volume seen as one of possibly several copies of the same ComicVine id. */
export interface ComicVolumeIdentity {
  id: number;
  comicvineId: number;
  title: string;
  folder: string | null;
  /** False for a volume still mirrored from a previous manager. */
  managed: boolean;
  issueCount: number;
  /**
   * Whether the row claims any file on disk: `comic_files` for a volume
   * Shelvarr owns, the mirrored issue paths for one it has not taken over yet.
   * A copy that holds nothing is the one safe to drop.
   */
  holdsFiles: boolean;
}

/**
 * Every volume in the library that carries a ComicVine id, for spotting the
 * same volume held by more than one row.
 *
 * Unlike `getComicVolumeFolders` this does not need a folder: a duplicate that
 * never got one is exactly the kind that has to be found.
 */
export function getComicVolumeIdentities(): ComicVolumeIdentity[] {
  return query<{
    id: number;
    comicvine_id: number;
    title: string;
    folder: string | null;
    managed: number;
    issue_count: number | null;
    holds_files: number;
  }>(
    `SELECT c.id, c.comicvine_id, c.title, c.folder, c.managed, c.issue_count,
            (EXISTS (SELECT 1 FROM comic_files f WHERE f.volume_id = c.id)
             OR EXISTS (SELECT 1 FROM comic_issues i
                         WHERE i.volume_id = c.id AND i.deleted_at IS NULL
                           AND i.files IS NOT NULL AND i.files NOT IN ('', '[]'))) AS holds_files
       FROM comics c
      WHERE c.deleted_at IS NULL AND c.comicvine_id IS NOT NULL
      ORDER BY c.id ASC`
  ).map((row) => ({
    id: row.id,
    comicvineId: row.comicvine_id,
    title: row.title,
    folder: row.folder,
    managed: row.managed === 1,
    issueCount: row.issue_count ?? 0,
    holdsFiles: row.holds_files === 1,
  }));
}

export interface UpsertManagedVolumeInput {
  /** Omit to create a new volume; supply to refresh an existing one. */
  id?: number;
  metadata: ComicVolumeMetadata;
  rootFolderId: number | null;
  folder: string | null;
  monitored?: boolean;
  monitorNewIssues?: boolean;
  customFolder?: boolean;
  specialVersion?: string | null;
  cover?: Buffer | null;
}

/**
 * Create or refresh a volume Shelvarr owns, from ComicVine metadata.
 *
 * A refresh deliberately leaves `monitored`, `folder` and `special_version`
 * alone unless they're passed, so a metadata refresh can't undo the user's
 * choices.
 */
export function upsertManagedComicVolume(input: UpsertManagedVolumeInput): number {
  const { metadata, rootFolderId, folder } = input;
  const now = Math.floor(Date.now() / 1000);

  if (input.id === undefined) {
    const row = insertReturning<{ id: number }>(
      `INSERT INTO comics (
         comicvine_id, title, alt_title, year, publisher, volume_number,
         description, site_url, monitored, monitor_new_issues, managed,
         root_folder_id, folder, custom_folder, special_version,
         issue_count, last_cv_fetch, cover, cover_url, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       RETURNING id`,
      [
        metadata.comicvineId,
        metadata.title,
        metadata.aliases[0] ?? null,
        metadata.year,
        metadata.publisher,
        metadata.volumeNumber,
        metadata.description,
        metadata.siteUrl,
        input.monitored === false ? 0 : 1,
        input.monitorNewIssues === false ? 0 : 1,
        rootFolderId,
        folder,
        input.customFolder ? 1 : 0,
        input.specialVersion ?? null,
        metadata.issueCount,
        now,
        input.cover ?? null,
        metadata.coverLink,
      ]
    );
    if (!row) throw new Error('Failed to create comic volume');
    ensureComicSlug(row.id);
    return row.id;
  }

  execute(
    `UPDATE comics SET
       comicvine_id = ?, title = ?, alt_title = ?, year = ?, publisher = ?,
       volume_number = ?, description = ?, site_url = ?, issue_count = ?,
       managed = 1, last_cv_fetch = ?, cover_url = ?,
       root_folder_id = COALESCE(?, root_folder_id),
       folder = COALESCE(?, folder),
       cover = COALESCE(?, cover),
       monitored = COALESCE(?, monitored),
       monitor_new_issues = COALESCE(?, monitor_new_issues),
       custom_folder = COALESCE(?, custom_folder),
       special_version = COALESCE(?, special_version),
       deleted_at = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      metadata.comicvineId,
      metadata.title,
      metadata.aliases[0] ?? null,
      metadata.year,
      metadata.publisher,
      metadata.volumeNumber,
      metadata.description,
      metadata.siteUrl,
      metadata.issueCount,
      now,
      metadata.coverLink,
      rootFolderId,
      folder,
      input.cover ?? null,
      input.monitored === undefined ? null : input.monitored ? 1 : 0,
      input.monitorNewIssues === undefined ? null : input.monitorNewIssues ? 1 : 0,
      input.customFolder === undefined ? null : input.customFolder ? 1 : 0,
      input.specialVersion ?? null,
      input.id,
    ]
  );
  // Only fills a gap: a refresh that rewrites the title leaves the slug — and
  // so the volume's URL — as it was.
  ensureComicSlug(input.id);
  return input.id;
}

/**
 * Find an unmatched (comicvine_id IS NULL) managed volume that claims a folder.
 * Returns a minimal object compatible with ComicFolderOwner so addVolume can adopt it.
 */
export function findUnmatchedVolumeByFolder(folder: string): {
  id: number;
  comicvineId: 0;
  folder: string;
  managed: boolean;
  title: string;
  year: number | null;
  publisher: string | null;
  volumeNumber: number;
  issueCount: number;
} | null {
  const key = folder.replace(/[\\/]+$/, '');
  const row = queryOne<{ id: number; folder: string; title: string }>(
    `SELECT id, folder, title FROM comics
      WHERE comicvine_id IS NULL AND managed = 1 AND deleted_at IS NULL
        AND folder = ?`,
    [key]
  );
  return row
    ? {
        id: row.id,
        comicvineId: 0,
        folder: row.folder,
        managed: true,
        title: row.title,
        year: null,
        publisher: null,
        volumeNumber: 1,
        issueCount: 0,
      }
    : null;
}

/**
 * Create an unmatched volume placeholder for a folder that has not been
 * matched to ComicVine yet.  The row is managed (Shelvarr owns it) so it
 * survives a mirror import and so it appears in the UI immediately.
 */
export function createUnmatchedVolume(
  rootFolderId: number,
  folder: string,
  title: string
): number {
  const row = insertReturning<{ id: number }>(
    `INSERT INTO comics (title, managed, root_folder_id, folder, monitored, monitor_new_issues, updated_at)
     VALUES (?, 1, ?, ?, 1, 0, CURRENT_TIMESTAMP)
     RETURNING id`,
    [title, rootFolderId, folder]
  );
  if (!row) throw new Error(`Failed to create unmatched volume for ${folder}`);
  ensureComicSlug(row.id);
  return row.id;
}

/**
 * Replace a volume's issues with a fresh set from ComicVine.
 *
 * Issues are keyed by ComicVine id so local ids — which read progress and the
 * native app's cache both reference — survive a refresh. Issues that vanish
 * upstream are tombstoned rather than deleted, for the same reason.
 */
export function replaceComicIssuesFromMetadata(
  volumeId: number,
  issues: ComicIssueMetadata[],
  options: { monitorNewIssues?: boolean } = {}
): { inserted: number; updated: number; tombstoned: number } {
  const monitorNew = options.monitorNewIssues !== false;
  const database = getDb();
  const existing = query<{ id: number; comicvine_id: number | null }>(
    'SELECT id, comicvine_id FROM comic_issues WHERE volume_id = ?',
    [volumeId]
  );
  const byComicvineId = new Map(
    existing.filter((row) => row.comicvine_id !== null).map((row) => [row.comicvine_id!, row.id])
  );

  const insert = database.prepare(
    `INSERT INTO comic_issues (
       volume_id, comicvine_id, comicvine_volume_id, issue_number,
       calculated_issue_number, title, date, description, monitored, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`
  );
  const update = database.prepare(
    `UPDATE comic_issues SET
       comicvine_volume_id = ?, issue_number = ?, calculated_issue_number = ?,
       title = ?, date = ?, description = ?, deleted_at = NULL,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  );

  let inserted = 0;
  let updated = 0;
  const seen = new Set<number>();

  const run = database.transaction(() => {
    for (const issue of issues) {
      const localId = byComicvineId.get(issue.comicvineId);
      if (localId === undefined) {
        insert.run(
          volumeId,
          issue.comicvineId,
          issue.volumeComicvineId,
          issue.issueNumber,
          issue.calculatedIssueNumber,
          issue.title,
          issue.date,
          issue.description,
          monitorNew ? 1 : 0
        );
        inserted += 1;
      } else {
        update.run(
          issue.volumeComicvineId,
          issue.issueNumber,
          issue.calculatedIssueNumber,
          issue.title,
          issue.date,
          issue.description,
          localId
        );
        updated += 1;
        seen.add(localId);
      }
    }
  });
  run();

  const stale = existing.filter((row) => !seen.has(row.id) && byComicvineId.has(row.comicvine_id!));
  let tombstoned = 0;
  for (const row of stale) {
    if (issues.some((issue) => issue.comicvineId === row.comicvine_id)) continue;
    execute('UPDATE comic_issues SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?', [row.id]);
    tombstoned += 1;
  }

  return { inserted, updated, tombstoned };
}

export function setComicVolumeMonitored(id: number, monitored: boolean): void {
  execute('UPDATE comics SET monitored = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
    monitored ? 1 : 0,
    id,
  ]);
}

export function setComicIssueMonitored(id: number, monitored: boolean): void {
  execute('UPDATE comic_issues SET monitored = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [
    monitored ? 1 : 0,
    id,
  ]);
}

export function setComicVolumeFolder(id: number, folder: string, custom: boolean): void {
  execute(
    'UPDATE comics SET folder = ?, custom_folder = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [folder, custom ? 1 : 0, id]
  );
}

export function setComicVolumeCover(id: number, cover: Buffer | null): void {
  execute('UPDATE comics SET cover = ? WHERE id = ?', [cover, id]);
}

export function getComicVolumeCover(id: number): Buffer | null {
  const row = queryOne<{ cover: Buffer | null }>('SELECT cover FROM comics WHERE id = ?', [id]);
  return row?.cover ?? null;
}

/**
 * Point a volume at a different ComicVine volume.
 *
 * `last_cv_fetch` is zeroed rather than the metadata being rewritten here: the
 * new id's title, year and issues have to come from ComicVine, and the
 * recurring refresh is what has the request budget for that.
 */
export function retargetComicVolume(id: number, comicvineId: number): void {
  execute(
    `UPDATE comics SET comicvine_id = ?, last_cv_fetch = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [comicvineId, id]
  );
}

/** Volumes whose ComicVine data is older than `maxAgeHours`, staleest first. */
export function getComicVolumesNeedingRefresh(
  maxAgeHours: number,
  limit = 25,
  rootFolderId?: number
): number[] {
  const cutoff = Math.floor(Date.now() / 1000) - maxAgeHours * 3600;
  return query<{ id: number }>(
    `SELECT id FROM comics
      WHERE managed = 1 AND deleted_at IS NULL AND comicvine_id IS NOT NULL
        AND last_cv_fetch <= ?
        ${rootFolderId === undefined ? '' : 'AND root_folder_id = ?'}
      ORDER BY last_cv_fetch ASC
      LIMIT ?`,
    rootFolderId === undefined ? [cutoff, limit] : [cutoff, rootFolderId, limit]
  ).map((row) => row.id);
}

/** Every volume filed under a root folder, for the library-wide rescan. */
export function getComicVolumeIdsInRootFolder(rootFolderId: number): number[] {
  return query<{ id: number }>(
    `SELECT id FROM comics
      WHERE root_folder_id = ? AND deleted_at IS NULL
      ORDER BY title ASC`,
    [rootFolderId]
  ).map((row) => row.id);
}

/** Monitored volumes that are still missing at least one monitored issue. */
export function getComicVolumesWithMissingIssues(limit = 100): number[] {
  return query<{ id: number }>(
    `SELECT DISTINCT c.id
       FROM comics c
       JOIN comic_issues i ON i.volume_id = c.id
      WHERE c.managed = 1
        AND c.monitored = 1
        AND c.deleted_at IS NULL
        AND i.monitored = 1
        AND i.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM comic_issue_files f WHERE f.issue_id = i.id)
      ORDER BY c.title ASC
      LIMIT ?`,
    [limit]
  ).map((row) => row.id);
}

// region Files
export function getComicFilesForVolume(volumeId: number): Array<ComicFile & { fileType: string }> {
  return query<{ id: number; filepath: string; size: number; file_type: string }>(
    'SELECT id, filepath, size, file_type FROM comic_files WHERE volume_id = ? ORDER BY filepath ASC',
    [volumeId]
  ).map((row) => ({
    id: row.id,
    filepath: row.filepath,
    size: row.size,
    fileType: row.file_type,
  }));
}

export function getComicFilesForIssue(issueId: number): ComicFile[] {
  return query<{ id: number; filepath: string; size: number }>(
    `SELECT f.id, f.filepath, f.size
       FROM comic_files f
       JOIN comic_issue_files l ON l.file_id = f.id
      WHERE l.issue_id = ?
      ORDER BY f.filepath ASC`,
    [issueId]
  );
}

export interface UpsertComicFileInput {
  volumeId: number;
  filepath: string;
  size: number;
  fileType?: 'issue' | 'cover' | 'metadata' | 'other';
}

/** Record a file, returning its id. Re-recording an existing path updates it. */
export function upsertComicFile(input: UpsertComicFileInput): number {
  const row = insertReturning<{ id: number }>(
    `INSERT INTO comic_files (volume_id, filepath, size, file_type)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(filepath) DO UPDATE SET
       volume_id = excluded.volume_id,
       size = excluded.size,
       file_type = excluded.file_type,
       updated_at = CURRENT_TIMESTAMP
     RETURNING id`,
    [input.volumeId, input.filepath, input.size, input.fileType ?? 'issue']
  );
  if (!row) throw new Error(`Failed to record comic file ${input.filepath}`);
  return row.id;
}

/**
 * Point a file at the issues it satisfies, replacing any previous automatic
 * links. Links a human made (`forced`) are left in place.
 */
export function linkComicFileToIssues(fileId: number, issueIds: number[], forced = false): void {
  const database = getDb();
  const insert = database.prepare(
    `INSERT INTO comic_issue_files (file_id, issue_id, forced)
     VALUES (?, ?, ?)
     ON CONFLICT(file_id, issue_id) DO UPDATE SET forced = MAX(forced, excluded.forced)`
  );

  database.transaction(() => {
    if (!forced) {
      database
        .prepare('DELETE FROM comic_issue_files WHERE file_id = ? AND forced = 0')
        .run(fileId);
    }
    for (const issueId of issueIds) insert.run(fileId, issueId, forced ? 1 : 0);
  })();
}

export function deleteComicFile(id: number): boolean {
  return execute('DELETE FROM comic_files WHERE id = ?', [id]).rowCount > 0;
}

/**
 * Forget files that are no longer on disk. Called at the end of a scan with
 * the paths that were actually found.
 */
export function pruneComicFiles(volumeId: number, keepPaths: string[]): number {
  if (keepPaths.length === 0) {
    return execute('DELETE FROM comic_files WHERE volume_id = ?', [volumeId]).rowCount;
  }
  const placeholders = keepPaths.map(() => '?').join(',');
  return execute(
    `DELETE FROM comic_files WHERE volume_id = ? AND filepath NOT IN (${placeholders})`,
    [volumeId, ...keepPaths]
  ).rowCount;
}

/** Move a file's recorded path, e.g. after a rename. */
export function updateComicFilePath(id: number, filepath: string): void {
  execute(
    'UPDATE comic_files SET filepath = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [filepath, id]
  );
}

/** Per-volume file counts, for the library list. */
export function getComicVolumeFileStats(volumeId: number): {
  issueCount: number;
  monitoredCount: number;
  downloadedCount: number;
  monitoredDownloadedCount: number;
  totalSize: number;
} {
  const row = queryOne<{
    issue_count: number;
    monitored_count: number;
    downloaded_count: number;
    monitored_downloaded_count: number;
  }>(
    `SELECT
       COUNT(*) AS issue_count,
       COALESCE(SUM(monitored), 0) AS monitored_count,
       COALESCE(SUM(has_file), 0) AS downloaded_count,
       COALESCE(SUM(CASE WHEN monitored = 1 AND has_file = 1 THEN 1 ELSE 0 END), 0)
         AS monitored_downloaded_count
     FROM (
       SELECT i.monitored,
              EXISTS (SELECT 1 FROM comic_issue_files f WHERE f.issue_id = i.id) AS has_file
         FROM comic_issues i
        WHERE i.volume_id = ? AND i.deleted_at IS NULL
     )`,
    [volumeId]
  );

  const sizeRow = queryOne<{ total: number }>(
    'SELECT COALESCE(SUM(size), 0) AS total FROM comic_files WHERE volume_id = ?',
    [volumeId]
  );

  return {
    issueCount: row?.issue_count ?? 0,
    monitoredCount: row?.monitored_count ?? 0,
    downloadedCount: row?.downloaded_count ?? 0,
    monitoredDownloadedCount: row?.monitored_downloaded_count ?? 0,
    totalSize: sizeRow?.total ?? 0,
  };
}

/** Recompute the denormalised counts on `comics` after a scan or refresh. */
export function refreshComicVolumeStats(volumeId: number): void {
  const stats = getComicVolumeFileStats(volumeId);
  execute(
    `UPDATE comics SET
       issue_count = ?, issue_count_monitored = ?,
       issues_downloaded = ?, issues_downloaded_monitored = ?,
       total_size = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      stats.issueCount,
      stats.monitoredCount,
      stats.downloadedCount,
      stats.monitoredDownloadedCount,
      stats.totalSize,
      volumeId,
    ]
  );
}
// endregion

/**
 * A managed volume in the comic wire shape.
 *
 * Keeping the shape stable means the web UI, the native app and its cached
 * data keep working unchanged as volumes move from mirrored to
 * Shelvarr-managed.
 */
export function getManagedComicDetail(id: number): ComicVolumeDetail | null {
  const row = queryOne<{
    id: number;
    slug: string | null;
    comicvine_id: number | null;
    title: string;
    year: number | null;
    publisher: string | null;
    volume_number: number | null;
    description: string | null;
    monitored: number;
    monitor_new_issues: number;
    folder: string | null;
    issue_count: number | null;
    issue_count_monitored: number | null;
    issues_downloaded: number | null;
    issues_downloaded_monitored: number | null;
    total_size: number | null;
    special_version: string | null;
    special_version_locked: number;
    site_url: string | null;
    root_folder_id: number | null;
  }>(
    `SELECT id, slug, comicvine_id, title, year, publisher, volume_number, description,
            monitored, monitor_new_issues, folder, issue_count, issue_count_monitored,
            issues_downloaded, issues_downloaded_monitored, total_size,
            special_version, special_version_locked, site_url, root_folder_id
       FROM comics
      WHERE id = ? AND managed = 1 AND deleted_at IS NULL`,
    [id]
  );
  if (!row) return null;

  const issueRows = query<{
    id: number;
    comicvine_id: number | null;
    issue_number: string | null;
    calculated_issue_number: number | null;
    title: string | null;
    date: string | null;
    description: string | null;
    monitored: number;
  }>(
    `SELECT id, comicvine_id, issue_number, calculated_issue_number, title,
            date, description, monitored
       FROM comic_issues
      WHERE volume_id = ? AND deleted_at IS NULL
      ORDER BY calculated_issue_number ASC`,
    [id]
  );

  // One query for every file link, rather than one per issue.
  const fileRows = query<{
    issue_id: number;
    file_id: number;
    filepath: string;
    size: number;
  }>(
    `SELECT l.issue_id, f.id AS file_id, f.filepath, f.size
       FROM comic_issue_files l
       JOIN comic_files f ON f.id = l.file_id
      WHERE f.volume_id = ?`,
    [id]
  );
  const filesByIssue = new Map<number, ComicFileRef[]>();
  for (const file of fileRows) {
    const list = filesByIssue.get(file.issue_id) ?? [];
    list.push({ id: file.file_id, filepath: file.filepath, size: file.size });
    filesByIssue.set(file.issue_id, list);
  }

  const generalFiles = query<{ id: number; filepath: string; size: number; file_type: string }>(
    `SELECT id, filepath, size, file_type FROM comic_files
      WHERE volume_id = ? AND file_type != 'issue'`,
    [id]
  ).map((file) => ({
    id: file.id,
    filepath: file.filepath,
    size: file.size,
    file_type: file.file_type,
  }));

  return {
    id: row.id,
    slug: row.slug || String(row.id),
    comicvine_id: row.comicvine_id ?? 0,
    title: row.title,
    year: row.year,
    publisher: row.publisher,
    volume_number: row.volume_number ?? 1,
    description: row.description ?? '',
    monitored: row.monitored === 1,
    monitor_new_issues: row.monitor_new_issues === 1,
    folder: row.folder ?? '',
    issue_count: row.issue_count ?? issueRows.length,
    issue_count_monitored: row.issue_count_monitored ?? 0,
    issues_downloaded: row.issues_downloaded ?? 0,
    issues_downloaded_monitored: row.issues_downloaded_monitored ?? 0,
    total_size: row.total_size,
    files_on_disk: 0,
    special_version: row.special_version,
    special_version_locked: row.special_version_locked === 1,
    site_url: row.site_url ?? '',
    root_folder: row.root_folder_id ?? 0,
    volume_folder: row.folder ?? '',
    issues: issueRows.map((issue) => ({
      id: issue.id,
      volume_id: row.id,
      comicvine_id: issue.comicvine_id ?? 0,
      issue_number: issue.issue_number ?? '',
      calculated_issue_number: issue.calculated_issue_number ?? 0,
      title: issue.title,
      date: issue.date,
      description: issue.description ?? '',
      monitored: issue.monitored === 1,
      files: filesByIssue.get(issue.id) ?? [],
    })),
    general_files: generalFiles,
  };
}

/** Where an issue's file lives on disk, for a managed volume. */
export function getManagedIssueFile(issueId: number): ComicFileRef | null {
  const row = queryOne<{ id: number; filepath: string; size: number }>(
    `SELECT f.id, f.filepath, f.size
       FROM comic_issue_files l
       JOIN comic_files f ON f.id = l.file_id
       JOIN comics c ON c.id = f.volume_id
      WHERE l.issue_id = ? AND c.managed = 1
      ORDER BY f.size DESC
      LIMIT 1`,
    [issueId]
  );
  return row ?? null;
}

/**
 * An issue's file, whether the volume is managed or a not-yet-migrated
 * mirror.
 */
export function getComicIssueFileRef(
  issueId: number
): { filepath: string; size: number } | null {
  const managed = getManagedIssueFile(issueId);
  if (managed) return { filepath: managed.filepath, size: managed.size };

  const row = queryOne<{ files: string | null }>(
    'SELECT files FROM comic_issues WHERE id = ? AND deleted_at IS NULL',
    [issueId]
  );
  if (!row?.files) return null;

  try {
    const files = JSON.parse(row.files) as ComicFileRef[];
    const file = files.find((entry) => entry.filepath);
    if (!file) return null;
    return { filepath: file.filepath, size: file.size ?? 0 };
  } catch {
    return null;
  }
}

/** One issue with its files, for the issue detail endpoint. */
export function getComicIssueDetail(issueId: number): ComicIssueSummary | null {
  const row = queryOne<{
    id: number;
    volume_id: number;
    comicvine_id: number | null;
    issue_number: string | null;
    calculated_issue_number: number | null;
    title: string | null;
    date: string | null;
    description: string | null;
    monitored: number;
    files: string | null;
    managed: number;
  }>(
    `SELECT i.id, i.volume_id, i.comicvine_id, i.issue_number,
            i.calculated_issue_number, i.title, i.date, i.description,
            i.monitored, i.files, c.managed
       FROM comic_issues i
       JOIN comics c ON c.id = i.volume_id
      WHERE i.id = ? AND i.deleted_at IS NULL`,
    [issueId]
  );
  if (!row) return null;

  let files: ComicFileRef[] = [];
  if (row.managed === 1) {
    files = getComicFilesForIssue(issueId);
  } else if (row.files) {
    try {
      files = JSON.parse(row.files) as ComicFileRef[];
    } catch {
      files = [];
    }
  }

  return {
    id: row.id,
    volume_id: row.volume_id,
    comicvine_id: row.comicvine_id ?? 0,
    issue_number: row.issue_number ?? '',
    calculated_issue_number: row.calculated_issue_number ?? 0,
    title: row.title,
    date: row.date,
    description: row.description ?? '',
    monitored: row.monitored === 1,
    files,
  };
}

// Aliases for compatibility
export const getPool = getDb;
export const initDatabaseAsync = initDatabase;

// ---------------------------------------------------------------------------
// User accounts and sessions
//
// Expiry is compared here as a raw stored string against `currentSqlTime()`,
// never through `sqlTimeToIso` — see the Timestamps section at the top of this
// file for why both sides must stay in SQLite's format.
// ---------------------------------------------------------------------------

interface UserRow {
  id: number;
  email: string;
  name: string | null;
  role: string;
  created_at: string;
  last_login_at: string | null;
}

function mapUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role === 'admin' ? 'admin' : 'user',
    createdAt: sqlTimeToIso(row.created_at),
    lastLoginAt: sqlTimeToIso(row.last_login_at),
  };
}

export function countUsers(): number {
  const row = queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM users');
  return row?.count ?? 0;
}

export function listUsers(): User[] {
  return query<UserRow>('SELECT * FROM users ORDER BY id ASC').map(mapUser);
}

export function getUserById(id: number): User | null {
  const row = queryOne<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
  return row ? mapUser(row) : null;
}

export function getUserByEmail(email: string): User | null {
  // The column is COLLATE NOCASE, so this comparison is case-insensitive.
  const row = queryOne<UserRow>('SELECT * FROM users WHERE email = ?', [email]);
  return row ? mapUser(row) : null;
}

/** Throws if the email is already taken — the UNIQUE index is the guard. */
export function createUser(email: string, name: string | null, role: UserRole): User {
  const result = execute('INSERT INTO users (email, name, role) VALUES (?, ?, ?)', [
    email,
    name,
    role,
  ]);
  const user = getUserById(result.lastInsertRowid);
  if (!user) throw new Error('Failed to create user');
  return user;
}

export function updateUser(
  id: number,
  changes: { name?: string | null; role?: UserRole }
): boolean {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (changes.name !== undefined) {
    sets.push('name = ?');
    params.push(changes.name);
  }
  if (changes.role !== undefined) {
    sets.push('role = ?');
    params.push(changes.role);
  }
  if (sets.length === 0) return false;
  params.push(id);
  return execute(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, params).rowCount > 0;
}

/**
 * Delete an account, along with the reading it did.
 *
 * Progress tables carry a plain user_id rather than a foreign key — id 0 is
 * the shared shelf and has no row in users — so the cascade has to be spelled
 * out here. The shared shelf is never touched.
 */
export function deleteUser(id: number): boolean {
  if (!Number.isInteger(id) || id <= SHARED_USER_ID) return false;
  const database = getDb();
  const txn = database.transaction(() => {
    for (const table of ['read_progress', 'comic_read_progress', 'epub_progression']) {
      database.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
    }
    return database.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  });
  return txn();
}

export function countAdmins(): number {
  const row = queryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM users WHERE role = 'admin'"
  );
  return row?.count ?? 0;
}

export function touchUserLogin(id: number): void {
  execute('UPDATE users SET last_login_at = CURRENT_TIMESTAMP WHERE id = ?', [id]);
}

interface SessionRow {
  id: number;
  user_id: number;
  token_hash: string;
  client: string;
  label: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    userId: row.user_id,
    client: row.client === 'native' ? 'native' : 'web',
    label: row.label,
    createdAt: sqlTimeToIso(row.created_at),
    lastSeenAt: sqlTimeToIso(row.last_seen_at),
    expiresAt: sqlTimeToIso(row.expires_at),
  };
}

export function createSessionRecord(input: {
  userId: number;
  tokenHash: string;
  client: AuthClient;
  label?: string | null;
  ttlSeconds: number;
}): Session {
  const result = execute(
    `INSERT INTO auth_sessions (user_id, token_hash, client, label, expires_at)
     VALUES (?, ?, ?, ?, datetime('now', ?))`,
    [
      input.userId,
      input.tokenHash,
      input.client,
      input.label ?? null,
      `+${Math.floor(input.ttlSeconds)} seconds`,
    ]
  );
  const row = queryOne<SessionRow>('SELECT * FROM auth_sessions WHERE id = ?', [
    result.lastInsertRowid,
  ]);
  if (!row) throw new Error('Failed to create session');
  return mapSession(row);
}

/**
 * Look up a live session by token hash. Expired rows are ignored, and swept
 * as they are met so the table stays tidy without a separate reaper.
 */
export function getSessionByTokenHash(tokenHash: string): AuthenticatedSession | null {
  const row = queryOne<SessionRow>('SELECT * FROM auth_sessions WHERE token_hash = ?', [
    tokenHash,
  ]);
  if (!row) return null;

  if (row.expires_at <= currentSqlTime()) {
    execute('DELETE FROM auth_sessions WHERE id = ?', [row.id]);
    return null;
  }

  const user = getUserById(row.user_id);
  if (!user) return null;
  return { user, session: mapSession(row) };
}

/** SQLite's idea of now, in the same format as every stored timestamp. */
function currentSqlTime(): string {
  const row = queryOne<{ now: string }>('SELECT CURRENT_TIMESTAMP AS now');
  return row?.now ?? '';
}

/**
 * Record that a session was just used. Written at most once a minute, so a
 * page full of thumbnails does not become a page full of writes.
 */
export function touchSession(id: number): void {
  execute(
    `UPDATE auth_sessions SET last_seen_at = CURRENT_TIMESTAMP
     WHERE id = ? AND last_seen_at < datetime('now', '-60 seconds')`,
    [id]
  );
}

export function listSessionsForUser(userId: number): Session[] {
  return query<SessionRow>(
    'SELECT * FROM auth_sessions WHERE user_id = ? ORDER BY last_seen_at DESC',
    [userId]
  ).map(mapSession);
}

export function deleteSessionByTokenHash(tokenHash: string): boolean {
  return execute('DELETE FROM auth_sessions WHERE token_hash = ?', [tokenHash]).rowCount > 0;
}

/** Pass `userId` to make sure one person cannot revoke another's session. */
export function deleteSession(id: number, userId?: number): boolean {
  if (userId === undefined) {
    return execute('DELETE FROM auth_sessions WHERE id = ?', [id]).rowCount > 0;
  }
  return (
    execute('DELETE FROM auth_sessions WHERE id = ? AND user_id = ?', [id, userId]).rowCount > 0
  );
}

export function deleteSessionsForUser(userId: number): number {
  return execute('DELETE FROM auth_sessions WHERE user_id = ?', [userId]).rowCount;
}

export function pruneExpiredSessions(): number {
  return execute('DELETE FROM auth_sessions WHERE expires_at <= CURRENT_TIMESTAMP').rowCount;
}

export interface LoginCodeRow {
  id: number;
  user_id: number;
  code_hash: string;
  client: string;
  redirect_to: string | null;
  attempts: number;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
  revoked_at: string | null;
}

export function createLoginCode(input: {
  userId: number;
  codeHash: string;
  client: AuthClient;
  redirectTo?: string | null;
  ttlSeconds: number;
}): LoginCodeRow {
  const result = execute(
    `INSERT INTO login_codes (user_id, code_hash, client, redirect_to, expires_at)
     VALUES (?, ?, ?, ?, datetime('now', ?))`,
    [
      input.userId,
      input.codeHash,
      input.client,
      input.redirectTo ?? null,
      `+${Math.floor(input.ttlSeconds)} seconds`,
    ]
  );
  const row = queryOne<LoginCodeRow>('SELECT * FROM login_codes WHERE id = ?', [
    result.lastInsertRowid,
  ]);
  if (!row) throw new Error('Failed to create login code');
  return row;
}

/**
 * The code a person is currently expected to type, if any.
 *
 * Looked up by account rather than by code: six characters are not unique
 * enough to index on, and requiring the address as well as the code is what
 * keeps a guess from being a global one.
 */
export function getPendingLoginCode(userId: number, client: AuthClient): LoginCodeRow | null {
  return queryOne<LoginCodeRow>(
    `SELECT * FROM login_codes
     WHERE user_id = ? AND client = ? AND revoked_at IS NULL AND consumed_at IS NULL
     ORDER BY id DESC LIMIT 1`,
    [userId, client]
  );
}

export function isLoginCodeExpired(row: LoginCodeRow): boolean {
  return row.expires_at <= currentSqlTime();
}

/** Count a wrong guess, and report how many this code has now had. */
export function recordLoginCodeAttempt(id: number): number {
  execute('UPDATE login_codes SET attempts = attempts + 1 WHERE id = ?', [id]);
  const row = queryOne<{ attempts: number }>('SELECT attempts FROM login_codes WHERE id = ?', [id]);
  return row?.attempts ?? 0;
}

/**
 * Spend a code, refusing if it has already been spent. The UPDATE ... WHERE
 * consumed_at IS NULL is atomic, so two clients racing the same code cannot
 * both win — which is what makes one code mean exactly one session.
 */
export function consumeLoginCode(id: number): boolean {
  return (
    execute(
      `UPDATE login_codes SET consumed_at = CURRENT_TIMESTAMP
       WHERE id = ?
         AND consumed_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > CURRENT_TIMESTAMP`,
      [id]
    ).rowCount > 0
  );
}

/**
 * Retire outstanding codes for a person, so asking for a new one invalidates
 * the old. The rows stay: deleting them would also delete the record the rate
 * limit counts, letting someone request codes forever by asking one at a time.
 */
export function revokePendingLoginCodes(userId: number, client: AuthClient): number {
  return execute(
    `UPDATE login_codes SET revoked_at = CURRENT_TIMESTAMP
     WHERE user_id = ? AND client = ? AND revoked_at IS NULL AND consumed_at IS NULL`,
    [userId, client]
  ).rowCount;
}

/** Retire a single code, by id. */
export function revokeLoginCode(id: number): boolean {
  return (
    execute(
      'UPDATE login_codes SET revoked_at = CURRENT_TIMESTAMP WHERE id = ? AND revoked_at IS NULL',
      [id]
    ).rowCount > 0
  );
}

export function pruneExpiredLoginCodes(): number {
  return execute('DELETE FROM login_codes WHERE expires_at <= CURRENT_TIMESTAMP').rowCount;
}

/**
 * How many codes a person has asked for lately; the rate limit reads this.
 * Counts every request in the window, retired and spent ones included.
 */
export function countRecentLoginCodes(userId: number, withinSeconds: number): number {
  const row = queryOne<{ count: number }>(
    `SELECT COUNT(*) AS count FROM login_codes
     WHERE user_id = ? AND created_at > datetime('now', ?)`,
    [userId, `-${Math.floor(withinSeconds)} seconds`]
  );
  return row?.count ?? 0;
}
