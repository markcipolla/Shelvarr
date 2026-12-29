/**
 * What happens when a comic download goes wrong in a way that isn't fatal:
 * the link dies between search and download, or the host rate-limits us.
 *
 * These drive the real `comic_download` task handler through the queue, with
 * only `fetch` stubbed, so the download client's own 404/429 handling is part
 * of what's under test.
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { ComicVolumeDetail, ComicIssueSummary } from '@shelvarr/types';
import { clearLogBuffer, readLogBuffer } from '../../lib/utils/logger.js';

let db: typeof import('../../lib/db/index.js');
let queue: typeof import('@shelvarr/services/queue/index');
let sweep: typeof import('@shelvarr/services/comics/scratch');
let dataDir: string;
let libraryDir: string;
let scratchDir: string;
/** Re-point the config at another scratch directory. Set up in `before`. */
let useScratchDir: (downloadDir: string) => void;

const realFetch = globalThis.fetch;

const LINK_A = 'https://getcomics.org/dls/AAA';
const LINK_B = 'https://getcomics.org/dls/BBB';

/** A response the download client accepts as a real, resumable file. */
function fileResponse(body: string, url: string): Response {
  return new Response(body, {
    status: 206,
    headers: {
      'content-type': 'application/zip',
      'content-range': `bytes 0-${body.length - 1}/${body.length}`,
      'content-disposition': 'attachment; filename="Immortal Hulk 001.cbz"',
      'accept-ranges': 'bytes',
    },
  }) as Response & { url: string };
}

/**
 * Stub `fetch` with a per-URL handler. The client probes with a range request
 * and then fetches the body, so each URL is asked for more than once.
 */
function stubFetch(responses: Record<string, () => Response>): { calls: string[] } {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push(url);

    const make = responses[url];
    if (!make) return new Response('not found', { status: 404 });

    const response = make();
    // `Response.url` is read-only and empty for a constructed response; the
    // client reads it to follow redirects, so give it the URL it asked for.
    Object.defineProperty(response, 'url', { value: url });
    return response;
  }) as typeof fetch;
  return { calls };
}

function makeIssue(overrides: Partial<ComicIssueSummary> = {}): ComicIssueSummary {
  return {
    id: 9001,
    volume_id: 501,
    comicvine_id: 8001,
    issue_number: '1',
    calculated_issue_number: 1,
    title: 'Chapter One',
    date: '2018-06-13',
    description: '',
    monitored: true,
    files: [],
    ...overrides,
  };
}

function makeVolume(): ComicVolumeDetail {
  const issues = [makeIssue()];
  return {
    id: 501,
    comicvine_id: 5501,
    title: 'Immortal Hulk',
    year: 2018,
    publisher: 'Marvel',
    volume_number: 1,
    description: '',
    monitored: true,
    monitor_new_issues: false,
    folder: libraryDir,
    issue_count: issues.length,
    issue_count_monitored: issues.length,
    issues_downloaded: 0,
    issues_downloaded_monitored: 0,
    total_size: 0,
    special_version: null,
    special_version_locked: false,
    site_url: '',
    root_folder: 1,
    volume_folder: 'Immortal Hulk',
    issues,
    general_files: [],
  };
}

/**
 * Queue a download for the volume and run its task to completion, returning
 * the task's final status. `runTask` records a handler's error on the task
 * rather than re-throwing, so the status is how a failure is observed.
 */
async function runDownload(id: number): Promise<string> {
  const task = queue.createTask('comic_download', { comicDownloadId: id });
  await queue.runTask(task.id);
  return queue.getTask(task.id)?.status ?? 'missing';
}

describe('Comic download retries', () => {
  before(async () => {
    const stamp = Date.now();
    dataDir = `/tmp/shelvarr-comic-retry-test-${stamp}`;
    libraryDir = join(dataDir, 'library', 'Immortal Hulk');
    scratchDir = join(dataDir, 'downloads');
    process.env['DATA_DIR'] = dataDir;
    process.env['DB_PATH'] = join(dataDir, 'test.db');
    mkdirSync(libraryDir, { recursive: true });
    mkdirSync(scratchDir, { recursive: true });

    db = await import('../../lib/db/index.js');
    db.initDatabase();

    const { initServiceConfig } = await import('@shelvarr/services');
    useScratchDir = (downloadDir: string) =>
      initServiceConfig({
        dataDir,
        libraryRoot: join(dataDir, 'library'),
        dbPath: join(dataDir, 'test.db'),
        getcomics: {
          baseUrl: 'https://getcomics.org',
          downloadDir,
          hostPreference: ['getcomics', 'pixeldrain'],
          renameDownloadedFiles: true,
        },
        supportedExtensions: ['.cbz'],
      });
    useScratchDir(scratchDir);

    queue = await import('@shelvarr/services/queue/index');
    sweep = await import('@shelvarr/services/comics/scratch');
  });

  after(() => {
    globalThis.fetch = realFetch;
    if (db) db.closeDatabase();
    rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    db.getDb().exec(
      'DELETE FROM tasks; DELETE FROM comic_downloads; DELETE FROM comic_blocklist;' +
        ' DELETE FROM comic_download_history; DELETE FROM comic_issues; DELETE FROM comics;'
    );
    for (const entry of readdirSync(libraryDir)) {
      rmSync(join(libraryDir, entry), { force: true });
    }
    for (const entry of readdirSync(scratchDir)) {
      rmSync(join(scratchDir, entry), { force: true });
    }
    db.upsertComicDetail(makeVolume());
    // GetComics is off until someone switches it on, and the download
    // handler refuses to run while it is off.
    db.upsertDownloadSourceConfig('getcomics', true);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('refuses to download while GetComics is switched off', async () => {
    db.upsertDownloadSourceConfig('getcomics', false);
    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });

    const download = db.addComicDownload({
      volumeId: 501,
      issueId: 9001,
      host: 'getcomics',
      downloadLink: LINK_A,
      filenameBody: 'Immortal Hulk (2018) Volume 01 Issue 001',
    });

    assert.strictEqual(await runDownload(download.id), 'failed');
    assert.strictEqual(
      existsSync(join(libraryDir, 'Immortal Hulk (2018) Volume 01 Issue 001.cbz')),
      false,
      'nothing was fetched'
    );
  });

  it('falls back to an alternate link when the first one is dead', async () => {
    stubFetch({
      [LINK_A]: () => new Response('gone', { status: 404 }),
      [LINK_B]: () => fileResponse('comic-bytes', LINK_B),
    });

    const download = db.addComicDownload({
      volumeId: 501,
      issueId: 9001,
      host: 'getcomics',
      downloadLink: LINK_A,
      alternateLinks: [{ host: 'getcomics', link: LINK_B }],
      filenameBody: 'Immortal Hulk (2018) Volume 01 Issue 001',
    });

    assert.strictEqual(await runDownload(download.id), 'completed');

    const after = db.getComicDownload(download.id)!;
    assert.strictEqual(after.state, 'completed');
    assert.strictEqual(after.downloadLink, LINK_B, 'switched to the alternate');
    assert.deepStrictEqual(after.alternateLinks, [], 'the alternate was consumed');
    assert.ok(
      existsSync(join(libraryDir, 'Immortal Hulk (2018) Volume 01 Issue 001.cbz')),
      'the file landed in the volume folder'
    );

    // The dead link is remembered so later searches skip it.
    assert.ok(db.comicBlocklistContains(LINK_A));
    assert.ok(!db.comicBlocklistContains(LINK_B));
  });

  // Without this the issue keeps no record of having been downloaded, so the
  // next auto-search sweep queues it again — thousands of times over, each
  // copy filed beside the last as `… (2)`, until the disk fills.
  it('records the imported file against its issue, so the next sweep skips it', async () => {
    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });
    db.execute('UPDATE comics SET managed = 1 WHERE id = 501');
    assert.deepStrictEqual(
      db.getComicVolumesWithMissingIssues(),
      [501],
      'the issue has no file to begin with'
    );

    const download = db.addComicDownload({
      volumeId: 501,
      issueId: 9001,
      host: 'getcomics',
      downloadLink: LINK_A,
      filenameBody: 'Immortal Hulk (2018) Volume 01 Issue 001',
    });

    assert.strictEqual(await runDownload(download.id), 'completed');

    assert.deepStrictEqual(
      db.getComicVolumesWithMissingIssues(),
      [],
      'the volume is no longer missing anything'
    );
  });

  // A GetComics article for a one-shot or a collection names no issue, so
  // the import has no number to put in the filename and the scan has none to
  // read back out of it — it writes the file off as a TPB for a volume that
  // isn't one. The download row knows which issue it was queued for, and that
  // has to outlast the rescans, or the issue reads as missing again and the
  // same bytes are fetched once more as `… (2)`.
  it('records a file whose name carries no issue number', async () => {
    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });
    db.execute('UPDATE comics SET managed = 1 WHERE id = 501');

    const download = db.addComicDownload({
      volumeId: 501,
      issueId: 9001,
      host: 'getcomics',
      downloadLink: LINK_A,
      filenameBody: 'Immortal Hulk (2018) Volume 01',
    });

    assert.strictEqual(await runDownload(download.id), 'completed');
    assert.ok(
      existsSync(join(libraryDir, 'Immortal Hulk (2018) Volume 01.cbz')),
      'the file landed in the volume folder'
    );
    assert.deepStrictEqual(
      db.getComicVolumesWithMissingIssues(),
      [],
      'the issue counts as downloaded'
    );

    const { scanVolumeFiles } = await import('@shelvarr/services/comics/scan');
    await scanVolumeFiles(501);
    assert.deepStrictEqual(
      db.getComicVolumesWithMissingIssues(),
      [],
      'and still does after a rescan that cannot place the file itself'
    );
  });

  // A rate-limited task waits its turn in the retry queue with its row back at
  // `queued`; once the heartbeat goes cold `comic_resume` enqueues a second
  // task for the same row, and both used to fetch and import the same bytes —
  // the loser filing them as `… (2)`.
  it('does nothing when a second task arrives for a download already imported', async () => {
    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });

    const download = db.addComicDownload({
      volumeId: 501,
      issueId: 9001,
      host: 'getcomics',
      downloadLink: LINK_A,
      filenameBody: 'Immortal Hulk (2018) Volume 01 Issue 001',
    });

    assert.strictEqual(await runDownload(download.id), 'completed');

    const second = queue.createTask('comic_download', { comicDownloadId: download.id });
    await queue.runTask(second.id);

    assert.strictEqual(queue.getTask(second.id)?.status, 'completed');
    assert.deepStrictEqual(
      readdirSync(libraryDir),
      ['Immortal Hulk (2018) Volume 01 Issue 001.cbz'],
      'no second copy was filed'
    );
  });

  // The other half of the case above, through to what the library ends up
  // believing. A name with no issue number in it is not merely untidy: the
  // scan reads the issue back out of the filename, and with no number to
  // read it takes the file for the volume's own collected edition and files
  // it under issue one. That is what left Birdking's issues two and three
  // reading as missing however many times the volume was rescanned.
  it('files a volume-titled release under its own issue once rescanned', async () => {
    const detail = makeVolume();
    detail.issues = [
      makeIssue(),
      makeIssue({ id: 9002, comicvine_id: 8002, issue_number: '2', calculated_issue_number: 2 }),
      makeIssue({ id: 9003, comicvine_id: 8003, issue_number: '3', calculated_issue_number: 3 }),
    ];
    db.upsertComicDetail(detail);
    db.execute('UPDATE comics SET managed = 1 WHERE id = 501');

    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });
    const post = {
      id: 7,
      title: 'Immortal Hulk Vol. 2 (2019)',
      link: 'https://getcomics.org/marvel/immortal-hulk-vol-2/',
      date: '2019-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk Vol. 2</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2019</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        '<hr />',
    };

    const getcomics = await import('@shelvarr/services/comics/getcomics/index');
    const [queued] = await getcomics.createDownloadsFromPost({
      volumeId: 501,
      post,
      issueId: 9002,
      forceMatch: true,
    });

    assert.strictEqual(queued!.issueId, 9002);
    assert.strictEqual(
      queued!.filenameBody,
      'Immortal Hulk (2018) Volume 01 Issue 002',
      'the filename says which issue it is, not just which volume'
    );

    assert.strictEqual(await runDownload(queued!.id), 'completed');

    // And the scan, reading only the filename, agrees.
    const { scanVolumeFiles } = await import('@shelvarr/services/comics/scan');
    await scanVolumeFiles(501);
    assert.deepStrictEqual(
      db
        .getDb()
        .prepare('SELECT DISTINCT issue_id FROM comic_issue_files ORDER BY issue_id')
        .all(),
      [{ issue_id: 9002 }],
      'issue two holds the file; issue one is still missing'
    );
  });

  it('fails once every link is exhausted, and says which error ended it', async () => {
    stubFetch({
      [LINK_A]: () => new Response('gone', { status: 404 }),
      [LINK_B]: () => new Response('gone too', { status: 410 }),
    });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
      alternateLinks: [{ host: 'getcomics', link: LINK_B }],
    });

    assert.strictEqual(await runDownload(download.id), 'failed');

    const after = db.getComicDownload(download.id)!;
    assert.strictEqual(after.state, 'failed');
    assert.match(after.error ?? '', /410/);
    assert.strictEqual(
      after.failureReason,
      'link-broken',
      'the links were dead, which is not the same as the host refusing us'
    );
    assert.ok(db.comicBlocklistContains(LINK_A));
    assert.ok(db.comicBlocklistContains(LINK_B));

    const history = db.getComicDownloadHistory(10, 501);
    assert.strictEqual(history.length, 1, 'a real failure is recorded in history');
    assert.strictEqual(history[0]!['failure_reason'], 'link-broken');
  });

  it('puts a rate-limited download back in the queue rather than failing it', async () => {
    stubFetch({ [LINK_A]: () => new Response('slow down', { status: 429 }) });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });

    assert.strictEqual(await runDownload(download.id), 'pending', 'requeued, not failed');

    const after = db.getComicDownload(download.id)!;
    assert.strictEqual(after.state, 'queued', 'still queued, not failed');
    assert.strictEqual(after.attempts, 1);
    assert.match(after.error ?? '', /Download limit reached/);
    assert.match(after.error ?? '', /attempt 1 of 5/);

    // Nothing went to history: the release is fine, the host is just busy.
    assert.strictEqual(db.getComicDownloadHistory(10, 501).length, 0);

    // The task is pending again so the retry queue can pick it up.
    const tasks = db.query<{ status: string }>("SELECT status FROM tasks WHERE type = 'comic_download'");
    assert.strictEqual(tasks[0]!.status, 'pending');
  });

  it('gives up on a host that keeps rate-limiting, so a later search can try elsewhere', async () => {
    stubFetch({ [LINK_A]: () => new Response('slow down', { status: 429 }) });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    // Four attempts already spent; this run is the fifth and last.
    db.execute('UPDATE comic_downloads SET attempts = 4 WHERE id = ?', [download.id]);

    assert.strictEqual(await runDownload(download.id), 'failed');

    const after = db.getComicDownload(download.id)!;
    assert.strictEqual(after.state, 'failed');
    assert.strictEqual(after.attempts, 5);
    assert.match(after.error ?? '', /gave up after 5 attempts/);
    // The whole point of the card: the page can say "the host kept
    // rate-limiting us" without reading the error string.
    assert.strictEqual(after.failureReason, 'rate-limited');

    const history = db.getComicDownloadHistory(10, 501);
    assert.strictEqual(history.length, 1);
    assert.strictEqual(history[0]!['failure_reason'], 'rate-limited');
  });

  it('clears the abandonment reason when the download is driven again', async () => {
    stubFetch({ [LINK_A]: () => new Response('slow down', { status: 429 }) });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    db.execute('UPDATE comic_downloads SET attempts = 4 WHERE id = ?', [download.id]);
    await runDownload(download.id);
    assert.strictEqual(db.getComicDownload(download.id)!.failureReason, 'rate-limited');

    db.resetComicDownloadForRetry(download.id);
    const reset = db.getComicDownload(download.id)!;
    assert.strictEqual(reset.state, 'queued');
    assert.strictEqual(reset.failureReason, null, 'a queued download has not failed');
  });

  it('says the library folder was the problem, not the release', async () => {
    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    // Point the volume at a folder that cannot be created: a path under a
    // regular file. Nothing is fetched, so this is not the release's fault.
    const blocker = join(dataDir, 'not-a-folder');
    writeFileSync(blocker, 'in the way');
    db.execute('UPDATE comics SET folder = ? WHERE id = 501', [join(blocker, 'Hulk')]);

    assert.strictEqual(await runDownload(download.id), 'failed');
    assert.strictEqual(db.getComicDownload(download.id)!.failureReason, 'library-unwritable');
  });

  it('says the download folder was the problem before fetching anything', async () => {
    const stub = stubFetch({
      [LINK_A]: () => fileResponse('comic-bytes', LINK_A),
      [LINK_B]: () => fileResponse('comic-bytes', LINK_B),
    });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
      alternateLinks: [{ host: 'getcomics', link: LINK_B }],
    });

    // A scratch directory that cannot be created: a path under a regular file.
    // A missing data mount fails the same way, and used to fail every link in
    // turn — each one spending a slice of the host's download allowance.
    const blocker = join(dataDir, 'scratch-blocker');
    writeFileSync(blocker, 'in the way');
    useScratchDir(join(blocker, 'downloads'));
    try {
      assert.strictEqual(await runDownload(download.id), 'failed');
    } finally {
      useScratchDir(scratchDir);
    }

    const failed = db.getComicDownload(download.id)!;
    assert.strictEqual(failed.failureReason, 'library-unwritable');
    assert.match(failed.error ?? '', /scratch-blocker/);
    assert.deepStrictEqual(stub.calls, [], 'no link was tried');
  });

  it('explains a stale mount instead of the errno nobody can look up', async () => {
    const { describeWriteFailure } = await import('@shelvarr/services/utils/fs-errors');
    // What a vanished bind mount throws: libuv has no name for ESTALE, so the
    // code is `UNKNOWN` and the message is Linux's raw errno.
    const stale = Object.assign(
      new Error("Unknown system error -116, mkdir '/app/data/downloads'"),
      { errno: -116, code: 'UNKNOWN' }
    );

    const described = describeWriteFailure('/app/data/downloads', stale, 'write downloads to');
    assert.match(described.message, /gone stale/);
    assert.match(described.message, /restart the container/);
  });

  it('resumes a partial file rather than starting over', async () => {
    let bodyRequests = 0;
    stubFetch({
      [LINK_A]: () => {
        bodyRequests += 1;
        return fileResponse('comic-bytes', LINK_A);
      },
    });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
      filenameBody: 'Immortal Hulk (2018) Volume 01 Issue 001',
    });

    await runDownload(download.id);
    assert.ok(bodyRequests >= 2, 'probed and then fetched');
    assert.strictEqual(db.getComicDownload(download.id)!.state, 'completed');
  });

  it('throws away the dead link\'s partial file before trying the next', async () => {
    stubFetch({
      [LINK_A]: () => new Response('gone', { status: 404 }),
      [LINK_B]: () => fileResponse('comic-bytes', LINK_B),
    });

    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
      alternateLinks: [{ host: 'getcomics', link: LINK_B }],
      filenameBody: 'Immortal Hulk (2018) Volume 01 Issue 001',
    });

    // Both links suggest the same filename, so they share a scratch path. A
    // partial left by the first must not be resumed into the second's stream.
    writeFileSync(join(scratchDir, `${download.id}-Immortal Hulk 001.cbz`), 'junk');

    assert.strictEqual(await runDownload(download.id), 'completed');

    const imported = join(libraryDir, 'Immortal Hulk (2018) Volume 01 Issue 001.cbz');
    assert.strictEqual(readFileSync(imported, 'utf8'), 'comic-bytes');
  });

  it('records the article\'s other links as fallbacks when queueing', async () => {
    // One release, offered on two mirrors. Only the first is probed; the
    // second is kept for the download to fall back to.
    const post = {
      id: 1,
      title: 'Immortal Hulk #1',
      link: 'https://getcomics.org/marvel/immortal-hulk-1/',
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk #1</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        `<div class="aio-button-center"><a href="${LINK_B}" title="MIRROR DOWNLOAD">MIRROR DOWNLOAD</a></div>` +
        '<hr />',
    };

    stubFetch({
      [LINK_A]: () => fileResponse('comic-bytes', LINK_A),
      [LINK_B]: () => fileResponse('comic-bytes', LINK_B),
    });

    const getcomics = await import('@shelvarr/services/comics/getcomics/index');
    const created = await getcomics.createDownloadsFromPost({ volumeId: 501, post });

    assert.strictEqual(created.length, 1);
    assert.strictEqual(created[0]!.downloadLink, LINK_A);
    assert.deepStrictEqual(created[0]!.alternateLinks, [{ host: 'getcomics', link: LINK_B }]);
  });

  describe('favoured comic formats', () => {
    const post = {
      id: 1,
      title: 'Immortal Hulk #1',
      link: 'https://getcomics.org/marvel/immortal-hulk-1/',
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk #1</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        `<div class="aio-button-center"><a href="${LINK_B}" title="MIRROR DOWNLOAD">MIRROR DOWNLOAD</a></div>` +
        '<hr />',
    };
    const served = (link: string, filename: string) => () => {
      const response = fileResponse('comic-bytes', link);
      response.headers.set('content-disposition', `attachment; filename="${filename}"`);
      return response;
    };
    const queueFrom = async () => {
      const getcomics = await import('@shelvarr/services/comics/getcomics/index');
      const [created] = await getcomics.createDownloadsFromPost({ volumeId: 501, post });
      return created!;
    };

    afterEach(() => {
      db.getDb().exec("DELETE FROM settings WHERE key = 'comic_format_preference'");
    });

    it('takes the mirror serving a cbz, keeping the cbr as the fallback', async () => {
      stubFetch({
        [LINK_A]: served(LINK_A, 'Hulk 001.cbr'),
        [LINK_B]: served(LINK_B, 'Hulk 001.cbz'),
      });
      const created = await queueFrom();
      assert.strictEqual(created.downloadLink, LINK_B);
      assert.deepStrictEqual(created.alternateLinks, [{ host: 'getcomics', link: LINK_A }]);
    });

    it('follows the configured order, and stops asking once it has the favourite', async () => {
      db.setSetting('comic_format_preference', 'cbr, cbz');
      const { calls } = stubFetch({
        [LINK_A]: served(LINK_A, 'Hulk 001.cbr'),
        [LINK_B]: served(LINK_B, 'Hulk 001.cbz'),
      });
      assert.strictEqual((await queueFrom()).downloadLink, LINK_A);
      assert.ok(!calls.includes(LINK_B));
    });

    it('settles for a cbr when no mirror has better', async () => {
      stubFetch({
        [LINK_A]: served(LINK_A, 'Hulk 001.cbr'),
        [LINK_B]: () => new Response('', { status: 404 }),
      });
      assert.strictEqual((await queueFrom()).downloadLink, LINK_A);
    });
  });

  // Nothing about the library's opinion of a file changes the fact that the
  // bytes are already here. Three identical copies of one 157 MB release is
  // what this costs when the issue it satisfies can't be worked out — see
  // the numberless-filename case above.
  // Three volumes of Birdking, each its own OGN article naming no issue
  // number, all named themselves `Birdking (2022) Volume 01` and landed as
  // `… (2)` and `… (3)`: not what a rename would call them, and nothing the
  // scan can read an issue number back out of. The search was launched for a
  // specific issue, so the number was there to be used.
  it('names a release that carries no issue number after the issue it is for', async () => {
    const volume = makeVolume();
    volume.issues = [
      makeIssue(),
      makeIssue({ id: 9002, comicvine_id: 8002, issue_number: '2', calculated_issue_number: 2 }),
    ];
    volume.issue_count = 2;
    volume.issue_count_monitored = 2;
    db.upsertComicDetail(volume);

    const article = (id: number, slug: string, link: string) => ({
      id,
      title: 'Immortal Hulk',
      link: `https://getcomics.org/marvel/${slug}/`,
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${link}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        '<hr />',
    });

    stubFetch({
      [LINK_A]: () => fileResponse('comic-bytes', LINK_A),
      [LINK_B]: () => fileResponse('comic-bytes', LINK_B),
    });
    const getcomics = await import('@shelvarr/services/comics/getcomics/index');

    const [first] = await getcomics.createDownloadsFromPost({
      volumeId: 501,
      post: article(11, 'immortal-hulk-ogn-one', LINK_A),
      issueId: 9001,
      forceMatch: true,
    });
    const [second] = await getcomics.createDownloadsFromPost({
      volumeId: 501,
      post: article(12, 'immortal-hulk-ogn-two', LINK_B),
      issueId: 9002,
      forceMatch: true,
    });

    assert.strictEqual(first!.filenameBody, 'Immortal Hulk (2018) Volume 01 Issue 001');
    assert.strictEqual(second!.filenameBody, 'Immortal Hulk (2018) Volume 01 Issue 002');
  });

  it('refuses to fetch a release whose file is already on disk', async () => {
    const post = {
      id: 5,
      title: 'Immortal Hulk #1',
      link: 'https://getcomics.org/marvel/immortal-hulk-1-again/',
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk #1</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        `<div class="aio-button-center"><a href="${LINK_B}" title="MIRROR DOWNLOAD">MIRROR DOWNLOAD</a></div>` +
        '<hr />',
    };

    stubFetch({
      [LINK_A]: () => fileResponse('comic-bytes', LINK_A),
      [LINK_B]: () => fileResponse('comic-bytes', LINK_B),
    });

    const getcomics = await import('@shelvarr/services/comics/getcomics/index');
    const [first] = await getcomics.createDownloadsFromPost({ volumeId: 501, post });
    assert.strictEqual(await runDownload(first!.id), 'completed');
    const imported = join(libraryDir, 'Immortal Hulk (2018) Volume 01 Issue 001.cbz');
    assert.ok(existsSync(imported), 'the first copy landed');

    await assert.rejects(
      getcomics.createDownloadsFromPost({ volumeId: 501, post }),
      /Already downloaded/,
      'the same release must not be fetched twice'
    );

    // The mirror is the same file, so taking it instead is no better.
    db.getDb()
      .prepare('UPDATE comic_downloads SET download_link = ? WHERE id = ?')
      .run(LINK_B, first!.id);
    await assert.rejects(
      getcomics.createDownloadsFromPost({ volumeId: 501, post }),
      /Already downloaded/,
      'another mirror of a file we have is still a file we have'
    );

    // Deleting the copy is how you ask for it again.
    rmSync(imported);
    const again = await getcomics.createDownloadsFromPost({ volumeId: 501, post });
    assert.strictEqual(again.length, 1);
  });

  it('does not blocklist an article when the host was only rate-limiting', async () => {
    // The bug this covers: sweeping a large library is exactly what provokes
    // GetComics into rate-limiting, and a 429 on every mirror used to be
    // recorded as "no working links" — permanently, on an article whose links
    // serve the file perfectly well an hour later.
    const post = {
      id: 3,
      title: 'Immortal Hulk #1',
      link: 'https://getcomics.org/marvel/immortal-hulk-1-limited/',
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk #1</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        `<div class="aio-button-center"><a href="${LINK_B}" title="MIRROR DOWNLOAD">MIRROR DOWNLOAD</a></div>` +
        '<hr />',
    };

    stubFetch({
      [LINK_A]: () => new Response('slow down', { status: 429 }),
      [LINK_B]: () => new Response('slow down', { status: 429 }),
    });

    const getcomics = await import('@shelvarr/services/comics/getcomics/index');
    await assert.rejects(
      getcomics.createDownloadsFromPost({ volumeId: 501, post }),
      /not blocklisting it/
    );

    assert.ok(!db.comicBlocklistContains(post.link), 'article must stay searchable');
    assert.ok(!db.comicBlocklistContains(LINK_A));
    assert.ok(!db.comicBlocklistContains(LINK_B));
  });

  it('blocklists an article once every link has actually proved broken', async () => {
    const post = {
      id: 4,
      title: 'Immortal Hulk #1',
      link: 'https://getcomics.org/marvel/immortal-hulk-1-dead/',
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk #1</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        `<div class="aio-button-center"><a href="${LINK_B}" title="MIRROR DOWNLOAD">MIRROR DOWNLOAD</a></div>` +
        '<hr />',
    };

    stubFetch({
      [LINK_A]: () => new Response('gone', { status: 404 }),
      [LINK_B]: () => new Response('gone', { status: 404 }),
    });

    const getcomics = await import('@shelvarr/services/comics/getcomics/index');
    await assert.rejects(
      getcomics.createDownloadsFromPost({ volumeId: 501, post }),
      /No working download links/
    );

    assert.ok(db.comicBlocklistContains(post.link));
  });

  it('logs the full host mix on a group, including hosts nothing can resolve', async () => {
    // One release with a getcomics link (resolvable) alongside a mega and a
    // mediafire link (recognised by identifyHost, but never resolved/
    // downloaded — see NOTICE.md). The log line is the only record that those
    // two hosts were even offered.
    const megaLink = 'https://mega.nz/file/abc123';
    const mediafireLink = 'https://www.mediafire.com/file/xyz789';
    const post = {
      id: 2,
      title: 'Immortal Hulk #1',
      link: 'https://getcomics.org/marvel/immortal-hulk-1-mixed/',
      date: '2018-06-13T00:00:00',
      contentHtml:
        '<p style="text-align: center;"><strong>Immortal Hulk #1</strong><br />' +
        '<strong>Language :</strong> English | <strong>Year :</strong> 2018</p>' +
        `<p><div class="aio-button-center"><a href="${LINK_A}" title="DOWNLOAD NOW">DOWNLOAD NOW</a></div>` +
        `<div class="aio-button-center"><a href="${megaLink}" title="MEGA">MEGA</a></div>` +
        `<div class="aio-button-center"><a href="${mediafireLink}" title="MEDIAFIRE">MEDIAFIRE</a></div>` +
        '<hr />',
    };

    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });

    clearLogBuffer();
    const getcomics = await import('@shelvarr/services/comics/getcomics/index');
    await getcomics.createDownloadsFromPost({ volumeId: 501, post });

    const entry = readLogBuffer()
      .filter((line) => line.context === 'getcomics' && line.message === 'Host coverage')
      .at(-1);
    assert.ok(entry, 'expected a "Host coverage" log line');
    const data = JSON.parse(entry!.data!);
    assert.deepStrictEqual(data.hostsOffered, { getcomics: 1, mega: 1, mediafire: 1 });
    assert.deepStrictEqual(data.resolvable, ['getcomics']);
    assert.strictEqual(data.chosen, 'getcomics');
  });

  it('resumes a download orphaned by a restart, and leaves live ones alone', async () => {
    const orphan = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    const live = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_B,
    });
    // The orphan was last heard from an hour ago, mid-download; the other one
    // checked in a moment ago and is somebody else's work.
    db.execute(
      `UPDATE comic_downloads SET state = 'downloading',
              heartbeat_at = datetime('now', '-60 minutes') WHERE id = ?`,
      [orphan.id]
    );
    db.execute("UPDATE comic_downloads SET state = 'downloading' WHERE id = ?", [live.id]);

    // The sweep only queues the download tasks; stub the transport so the one
    // it starts finishes rather than reaching the network.
    stubFetch({ [LINK_A]: () => fileResponse('comic-bytes', LINK_A) });

    const task = queue.createTask('comic_resume', { staleMinutes: 30, limit: 25 });
    await queue.runTask(task.id);

    const result = queue.getTask(task.id)!;
    assert.strictEqual(result.status, 'completed');
    assert.deepStrictEqual(JSON.parse(result.result!).downloadIds, [orphan.id]);

    assert.strictEqual(
      db.getComicDownload(live.id)!.state,
      'downloading',
      'a download that is still checking in is left alone'
    );
  });

  it('will not let two sweeps claim the same orphan', () => {
    const orphan = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    db.execute(
      `UPDATE comic_downloads SET state = 'importing',
              heartbeat_at = datetime('now', '-60 minutes') WHERE id = ?`,
      [orphan.id]
    );

    // Two server processes sweeping at once: the claim is the same statement
    // that finds the row, so only the first one gets it.
    const first = db.claimStalledComicDownloads(30);
    const second = db.claimStalledComicDownloads(30);

    assert.deepStrictEqual(
      first.map((download) => download.id),
      [orphan.id]
    );
    assert.deepStrictEqual(second, []);
    assert.strictEqual(db.getComicDownload(orphan.id)!.state, 'queued');
  });

  it('keeps the heartbeat warm while a download is making progress', () => {
    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    db.execute(
      `UPDATE comic_downloads SET state = 'downloading',
              heartbeat_at = datetime('now', '-60 minutes') WHERE id = ?`,
      [download.id]
    );

    db.updateComicDownloadProgress(download.id, 2048, 4096);

    assert.deepStrictEqual(db.claimStalledComicDownloads(30), []);
  });

  it('reset clears the counters so a spent download can be driven again', () => {
    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });
    db.startComicDownloadAttempt(download.id);
    db.setComicDownloadState(download.id, 'failed', { error: 'nope' });

    db.resetComicDownloadForRetry(download.id);

    const after = db.getComicDownload(download.id)!;
    assert.strictEqual(after.state, 'queued');
    assert.strictEqual(after.attempts, 0);
    assert.strictEqual(after.progress, 0);
    assert.strictEqual(after.error, null);
  });
  describe('scratch sweep', () => {
    /** Put a download in the queue and a scratch file on disk for it. */
    function scratchFor(state: 'queued' | 'failed' | 'cancelled' | 'completed'): {
      id: number;
      path: string;
    } {
      const download = db.addComicDownload({
        volumeId: 501,
        host: 'getcomics',
        downloadLink: `${LINK_A}/${state}`,
      });
      if (state !== 'queued') db.setComicDownloadState(download.id, state);

      const path = join(scratchDir, `${download.id}-Immortal Hulk 001.cbz`);
      writeFileSync(path, 'partial-bytes');
      return { id: download.id, path };
    }

    /** Pretend a download's terminal state happened `hours` ago. */
    function backdate(id: number, hours: number): void {
      db.getDb()
        .prepare(
          `UPDATE comic_downloads SET completed_at = datetime('now', ?) WHERE id = ?`
        )
        .run(`-${hours} hours`, id);
    }

    it('leaves a live download alone', () => {
      const queued = scratchFor('queued');
      const result = sweep.sweepComicScratch();

      assert.ok(existsSync(queued.path));
      assert.deepStrictEqual(result.removed, []);
    });

    it('clears up after a cancelled download and a deleted one', () => {
      const cancelled = scratchFor('cancelled');
      const deleted = scratchFor('completed');
      db.deleteComicDownload(deleted.id);

      const result = sweep.sweepComicScratch();

      assert.ok(!existsSync(cancelled.path));
      assert.ok(!existsSync(deleted.path));
      assert.strictEqual(result.removed.length, 2);
      assert.strictEqual(result.bytes, 'partial-bytes'.length * 2);
    });

    it('keeps a fresh failure so a retry resumes rather than refetching', () => {
      const failed = scratchFor('failed');
      sweep.sweepComicScratch();
      assert.ok(existsSync(failed.path), 'a retry within the grace window reuses the bytes');
    });

    it('gives up on a failure nobody retried', () => {
      const failed = scratchFor('failed');
      backdate(failed.id, sweep.DEFAULT_KEEP_FAILED_HOURS + 1);

      sweep.sweepComicScratch();
      assert.ok(!existsSync(failed.path));
    });

    it('never touches a file that is not named for a download', () => {
      const stranger = join(scratchDir, 'notes.txt');
      writeFileSync(stranger, 'not ours');

      const result = sweep.sweepComicScratch();

      assert.ok(existsSync(stranger));
      assert.deepStrictEqual(result.removed, []);
    });
  });
});

describe('Comic download persistence', () => {
  before(async () => {
    if (!db) {
      dataDir = `/tmp/shelvarr-comic-retry-db-${Date.now()}`;
      process.env['DATA_DIR'] = dataDir;
      process.env['DB_PATH'] = join(dataDir, 'test.db');
      mkdirSync(dataDir, { recursive: true });
      db = await import('../../lib/db/index.js');
      db.initDatabase();
    }
  });

  beforeEach(() => {
    db.getDb().exec('DELETE FROM comic_downloads; DELETE FROM comic_issues; DELETE FROM comics;');
    db.upsertComicDetail(makeVolume());
  });

  it('round-trips alternate links, and treats a row without them as having none', () => {
    const withAlternates = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
      alternateLinks: [
        { host: 'getcomics', link: LINK_B },
        { host: 'pixeldrain', link: 'https://pixeldrain.com/u/xyz' },
      ],
    });
    const without = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: 'https://getcomics.org/dls/CCC',
    });

    assert.strictEqual(db.getComicDownload(withAlternates.id)!.alternateLinks.length, 2);
    assert.deepStrictEqual(db.getComicDownload(without.id)!.alternateLinks, []);
  });

  it('counts attempts, defers without ending the download, and switches links', () => {
    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
      alternateLinks: [{ host: 'pixeldrain', link: 'https://pixeldrain.com/u/xyz' }],
    });

    assert.strictEqual(db.startComicDownloadAttempt(download.id), 1);
    assert.strictEqual(db.startComicDownloadAttempt(download.id), 2);
    assert.strictEqual(db.getComicDownload(download.id)!.state, 'downloading');

    db.deferComicDownload(download.id, 'rate limited');
    const deferred = db.getComicDownload(download.id)!;
    assert.strictEqual(deferred.state, 'queued');
    assert.strictEqual(deferred.attempts, 2, 'a deferral keeps the attempts already spent');
    assert.strictEqual(deferred.completedAt, null);

    db.switchComicDownloadLink(download.id, { host: 'pixeldrain', link: 'https://pixeldrain.com/u/xyz' }, []);
    const switched = db.getComicDownload(download.id)!;
    assert.strictEqual(switched.host, 'pixeldrain');
    assert.strictEqual(switched.downloadLink, 'https://pixeldrain.com/u/xyz');
    assert.deepStrictEqual(switched.alternateLinks, []);
    assert.strictEqual(switched.progress, 0, 'a different link is a different file');
  });

  it('keeps a failure reason only while the row is failed', () => {
    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });

    db.setComicDownloadState(download.id, 'failed', {
      error: 'Download limit reached',
      failureReason: 'rate-limited',
    });
    assert.strictEqual(db.getComicDownload(download.id)!.failureReason, 'rate-limited');

    // Attempting it again is the row saying it has not failed yet.
    db.startComicDownloadAttempt(download.id);
    assert.strictEqual(db.getComicDownload(download.id)!.failureReason, null);

    // And a state change that carries no reason does not inherit the old one.
    db.setComicDownloadState(download.id, 'failed', { error: 'something else' });
    assert.strictEqual(db.getComicDownload(download.id)!.failureReason, null);
  });

  // The scratch sweep and the download queue both date these, and a naked
  // stored timestamp reads ten hours early on a machine in AEST.
  it('dates a download in a form that says which timezone it is in', () => {
    const before = Date.now();
    const download = db.addComicDownload({
      volumeId: 501,
      host: 'getcomics',
      downloadLink: LINK_A,
    });

    assert.match(download.createdAt, /Z$/);
    assert.match(download.heartbeatAt, /Z$/);
    assert.strictEqual(download.completedAt, null, 'nothing to date until it ends');

    // Whole seconds, so allow the boundary at either end.
    const createdAt = new Date(download.createdAt).getTime();
    assert.ok(
      createdAt >= before - 1000 && createdAt <= Date.now() + 1000,
      `createdAt ${download.createdAt} is not within a second of now`
    );

    db.setComicDownloadState(download.id, 'failed');
    assert.match(db.getComicDownload(download.id)!.completedAt!, /Z$/);
  });

});
