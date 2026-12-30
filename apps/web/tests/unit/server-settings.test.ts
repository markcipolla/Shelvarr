/**
 * Settings → Server: saved values winning over the environment, live.
 */

import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'shelvarr-server-settings-'));
process.env['DATA_DIR'] = dataDir;
process.env['DB_PATH'] = join(dataDir, 'test.db');
process.env['GETCOMICS_URL'] = 'https://env.example.com';

const db = await import('../../lib/db/index.js');
const serverSettings = await import('@shelvarr/services/server-settings/index');
const { getServiceConfig } = await import('@shelvarr/services/config');
const { getAuthConfig } = await import('@shelvarr/services/auth/config');
const scheduler = await import('@shelvarr/services/queue/scheduler');
const logger = await import('@shelvarr/services/utils/logger');

const { getServerSettings, updateServerSettings, InvalidServerSettingsError } = serverSettings;

function setting(name: string) {
  const found = getServerSettings().find((candidate) => candidate.name === name);
  assert.ok(found, `no setting called ${name}`);
  return found;
}

/** The complaint about one value, which must be refused. */
function rejection(name: string, value: string): string {
  try {
    updateServerSettings({ [name]: value });
  } catch (error) {
    assert.ok(error instanceof InvalidServerSettingsError);
    return error.fields[name] ?? '';
  }
  assert.fail(`${name}=${value} was accepted`);
}

describe('server settings', () => {
  before(() => {
    db.initDatabase();
  });

  afterEach(() => {
    updateServerSettings(Object.fromEntries(getServerSettings().map(({ name }) => [name, null])));
  });

  after(() => {
    db.closeDatabase();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('says where each value comes from', () => {
    assert.strictEqual(setting('GETCOMICS_URL').source, 'environment');
    assert.strictEqual(setting('GETCOMICS_URL').value, 'https://env.example.com');
    assert.strictEqual(setting('GETCOMICS_RENAME').source, 'default');
  });

  it('applies a saved value at once, and gives way to the environment on reset', () => {
    updateServerSettings({ GETCOMICS_URL: 'https://mirror.example.com/' });
    assert.strictEqual(setting('GETCOMICS_URL').source, 'saved');
    assert.strictEqual(getServiceConfig().getcomics.baseUrl, 'https://mirror.example.com');

    updateServerSettings({ GETCOMICS_URL: null });
    assert.strictEqual(getServiceConfig().getcomics.baseUrl, 'https://env.example.com');
  });

  it('reaches every consumer', () => {
    const downloads = join(dataDir, 'scratch', 'new');
    updateServerSettings({
      LIBRARY_ROOT: dataDir,
      GETCOMICS_DOWNLOAD_DIR: downloads,
      GETCOMICS_HOST_PREFERENCE: 'Pixeldrain, getcomics, pixeldrain',
      GETCOMICS_RENAME: 'false',
      SHELVARR_LOGIN_CODE_TTL: '120',
      SHELVARR_SESSION_TTL: '3600',
      SHELVARR_NATIVE_SESSION_TTL: '7200',
    });

    const config = getServiceConfig();
    assert.strictEqual(config.libraryRoot, dataDir);
    assert.strictEqual(config.getcomics.downloadDir, downloads);
    assert.ok(existsSync(downloads));
    assert.deepStrictEqual(config.getcomics.hostPreference, ['pixeldrain', 'getcomics']);
    assert.strictEqual(config.getcomics.renameDownloadedFiles, false);

    const auth = getAuthConfig();
    assert.strictEqual(auth.loginCodeTtlSeconds, 120);
    assert.strictEqual(auth.sessionTtlSeconds, 3600);
    assert.strictEqual(auth.nativeSessionTtlSeconds, 7200);
  });

  it('changes the log level and buffer without losing recent lines', () => {
    const log = logger.createLogger('test');
    log.info('before the change');
    updateServerSettings({ LOG_LEVEL: 'debug', LOG_BUFFER_SIZE: '5' });
    log.debug('now recorded');

    const messages = logger.readLogBuffer().map((entry) => entry.message);
    assert.ok(messages.includes('before the change'));
    assert.ok(messages.includes('now recorded'));
    assert.strictEqual(logger.getLogBufferStats().capacity, 5);

    updateServerSettings({ LOG_LEVEL: null, LOG_BUFFER_SIZE: null });
    assert.strictEqual(logger.getLogBufferStats().level, 'info');
    assert.strictEqual(logger.getLogBufferStats().capacity, 2000);
  });

  it('stops and starts recurring jobs without a restart', async () => {
    updateServerSettings({ SCHEDULER_ENABLED: 'false' });
    scheduler.startScheduler({ tickMs: 5 });
    try {
      db.getDb().exec("UPDATE scheduled_tasks SET enabled = 0 WHERE name <> 'auth_prune'");
      db.getDb().exec("UPDATE scheduled_tasks SET next_run = 0 WHERE name = 'auth_prune'");
      await new Promise((done) => setTimeout(done, 40));
      assert.strictEqual(scheduler.getSchedule('auth_prune')?.lastRun, null);
      assert.ok(!scheduler.isSchedulerRunning());

      updateServerSettings({ SCHEDULER_ENABLED: 'true' });
      await new Promise((done) => setTimeout(done, 40));
      assert.ok(scheduler.getSchedule('auth_prune')?.lastRun);
      assert.ok(scheduler.isSchedulerRunning());
    } finally {
      scheduler.stopScheduler();
    }
  });

  it('refuses values that would break something', () => {
    assert.match(rejection('GETCOMICS_URL', 'file:///etc/passwd'), /http/);
    assert.match(rejection('GETCOMICS_HOST_PREFERENCE', 'getcomics, nope'), /nope/);
    assert.match(rejection('LIBRARY_ROOT', '/does/not/exist'), /not a folder/);
    assert.match(rejection('GETCOMICS_DOWNLOAD_DIR', 'relative'), /full path/);
    assert.match(rejection('SHELVARR_SESSION_TTL', '1'), /300/);
    assert.match(rejection('LOG_LEVEL', 'loud'), /debug/);
    assert.match(rejection('DATA_DIR', '/elsewhere'), /cannot be changed here/);
  });

  it('keeps the download folder, which is swept, out of libraries', () => {
    const library = join(dataDir, 'comics');
    mkdirSync(library);
    db.execute("INSERT INTO libraries (name, path, type) VALUES ('Comics', ?, 'comic')", [library]);

    assert.match(rejection('GETCOMICS_DOWNLOAD_DIR', library), /library/);
    assert.match(rejection('GETCOMICS_DOWNLOAD_DIR', join(library, 'tmp')), /library/);
    updateServerSettings({ GETCOMICS_DOWNLOAD_DIR: `${library}-downloads` });
  });

  it('saves nothing when one value is bad', () => {
    assert.throws(() => updateServerSettings({ GETCOMICS_RENAME: 'false', LOG_LEVEL: 'loud' }));
    assert.strictEqual(setting('GETCOMICS_RENAME').source, 'default');
  });

  it('shows whether the diagnostics token is set, never the token', () => {
    process.env['SHELVARR_ADMIN_API_TOKEN'] = 's'.repeat(64);
    try {
      const token = serverSettings
        .getFixedServerSettings()
        .find(({ name }) => name === 'SHELVARR_ADMIN_API_TOKEN');
      assert.strictEqual(token?.value, 'set');
    } finally {
      delete process.env['SHELVARR_ADMIN_API_TOKEN'];
    }
  });
});
