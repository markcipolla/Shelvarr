/**
 * Settings → Server: the environment's configuration, seen and changed from
 * the browser.
 *
 * Everything in `DEFINITIONS` takes effect as soon as it is saved. What cannot
 * — the port, where the database lives, which user the container runs as — is
 * decided before the database is open, so it is reported by
 * `getFixedServerSettings` and never offered for editing.
 */

import { accessSync, constants, mkdirSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

import { getComicRootFolders, getDb, query, setSetting } from '@shelvarr/db';

import { getEnvironmentAdminToken } from '../admin/config';
import { getAuthConfig } from '../auth/config';
import { DEFAULT_HOST_PREFERENCE } from '../comics/getcomics/groups';
import { getServiceConfig } from '../config';
import { isSchedulerEnabled } from '../queue/scheduler';
import {
  createLogger,
  getLogBufferStats,
  MAX_BUFFER_SIZE,
  setLogBufferSize,
  setLogLevel,
  type LogLevel,
} from '../utils/logger';
import {
  hasStoredValue,
  SERVER_SETTING_KEYS,
  storedNumber,
  storedText,
  type ServerSettingName,
} from './stored';

export type { ServerSettingName } from './stored';

const log = createLogger('server-settings');

const LOG_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const DAY = 24 * 60 * 60;

export type ServerSettingKind = 'text' | 'flag' | 'number' | 'seconds' | 'choice';

/** A setting as the page shows it. Values travel as text, as in the environment. */
export interface ServerSetting {
  /** The environment variable it overrides, which doubles as its id. */
  name: ServerSettingName;
  group: string;
  label: string;
  description: string;
  kind: ServerSettingKind;
  value: string;
  /** Where the value comes from. */
  source: 'saved' | 'environment' | 'default';
  choices?: string[];
  min?: number;
  max?: number;
}

export interface FixedServerSetting {
  name: string;
  description: string;
  value: string;
}

type StoredValue = string | number | boolean | string[];

interface Definition {
  group: string;
  label: string;
  description: string;
  kind: ServerSettingKind;
  choices?: string[];
  min?: number;
  max?: number;
  /** The value in force. */
  current: () => string;
  /** Turn what was typed into what is stored, or throw saying why not. */
  parse: (raw: string) => StoredValue;
}

function parseFlag(raw: string): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error('must be true or false');
}

function wholeNumber(
  min: number,
  max: number
): Pick<Definition, 'min' | 'max' | 'parse'> {
  return {
    min,
    max,
    parse: (raw) => {
      const value = Number(raw);
      if (!/^\d+$/.test(raw) || value < min || value > max) {
        throw new Error(`must be a whole number from ${min} to ${max}`);
      }
      return value;
    },
  };
}

function absolutePath(raw: string): string {
  if (!isAbsolute(raw)) throw new Error('must be a full path, starting with /');
  return resolve(raw);
}

function parseLibraryRoot(raw: string): string {
  const path = absolutePath(raw);
  let isDirectory = false;
  try {
    isDirectory = statSync(path).isDirectory();
  } catch {
    // Reported below, the same as a path that is a file.
  }
  if (!isDirectory) throw new Error(`${path} is not a folder this server can see`);
  return path;
}

function isInside(parent: string, path: string): boolean {
  const rest = relative(resolve(parent), path);
  return rest === '' || (rest !== '..' && !rest.startsWith('../') && !isAbsolute(rest));
}

/**
 * The scratch folder is swept: files named like a finished download are
 * deleted. Inside a library that could be somebody's comic, and scans would
 * pick up half-written files, so that is refused outright.
 */
function parseDownloadDir(raw: string): string {
  const path = absolutePath(raw);

  const libraries = [
    ...query<{ path: string }>('SELECT path FROM libraries').map((row) => row.path),
    ...getComicRootFolders().map((folder) => folder.path),
  ];
  const library = libraries.find((candidate) => isInside(candidate, path));
  if (library) {
    throw new Error(`cannot be inside the library at ${library}: old files here are deleted`);
  }

  try {
    mkdirSync(path, { recursive: true });
    accessSync(path, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(`${path} cannot be written to by this server`);
  }
  return path;
}

function parseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('must be a web address, such as https://getcomics.org');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('must start with http:// or https://');
  }
  return raw.replace(/\/+$/, '');
}

function parseHosts(raw: string): string[] {
  const hosts = raw
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const known: string[] = DEFAULT_HOST_PREFERENCE;
  const unknown = hosts.find((host) => !known.includes(host));
  if (unknown) throw new Error(`does not know "${unknown}". Choose from ${known.join(', ')}`);
  return [...new Set(hosts)];
}

const DEFINITIONS: Record<ServerSettingName, Definition> = {
  LIBRARY_ROOT: {
    group: 'Files',
    label: 'Library root',
    description: 'Where the folder browser starts when you add a library.',
    kind: 'text',
    current: () => getServiceConfig().libraryRoot,
    parse: parseLibraryRoot,
  },
  GETCOMICS_DOWNLOAD_DIR: {
    group: 'Files',
    label: 'Download folder',
    description:
      'Scratch space for comics still downloading. Quickest on the same disk as your library. ' +
      'Files already in the old folder stay there.',
    kind: 'text',
    current: () => getServiceConfig().getcomics.downloadDir,
    parse: parseDownloadDir,
  },
  GETCOMICS_URL: {
    group: 'GetComics',
    label: 'Site address',
    description: 'Change this to use a mirror.',
    kind: 'text',
    current: () => getServiceConfig().getcomics.baseUrl,
    parse: parseUrl,
  },
  GETCOMICS_HOST_PREFERENCE: {
    group: 'GetComics',
    label: 'Download host order',
    description:
      `Comma-separated, first choice first. Hosts left out are tried last. ` +
      `Known hosts: ${DEFAULT_HOST_PREFERENCE.join(', ')}.`,
    kind: 'text',
    current: () => getServiceConfig().getcomics.hostPreference.join(', '),
    parse: parseHosts,
  },
  GETCOMICS_RENAME: {
    group: 'GetComics',
    label: 'Rename imported files',
    description: 'Follow the naming template. When off, files keep their original names.',
    kind: 'flag',
    current: () => String(getServiceConfig().getcomics.renameDownloadedFiles),
    parse: parseFlag,
  },
  SCHEDULER_ENABLED: {
    group: 'Background work',
    label: 'Run recurring jobs',
    description:
      'The master switch for every scheduled job, backups included. Jobs that are overdue when ' +
      'this is turned on start within a minute.',
    kind: 'flag',
    current: () => String(isSchedulerEnabled()),
    parse: parseFlag,
  },
  SHELVARR_LOGIN_CODE_TTL: {
    group: 'Sign-in',
    label: 'Sign-in codes last',
    description: 'How long an emailed code can be used.',
    kind: 'seconds',
    current: () => String(getAuthConfig().loginCodeTtlSeconds),
    ...wholeNumber(60, DAY),
  },
  SHELVARR_SESSION_TTL: {
    group: 'Sign-in',
    label: 'Browser sessions last',
    description: 'Applies from the next sign-in.',
    kind: 'seconds',
    current: () => String(getAuthConfig().sessionTtlSeconds),
    ...wholeNumber(300, 3650 * DAY),
  },
  SHELVARR_NATIVE_SESSION_TTL: {
    group: 'Sign-in',
    label: 'Stackarr app sessions last',
    description: 'Applies from the next sign-in.',
    kind: 'seconds',
    current: () => String(getAuthConfig().nativeSessionTtlSeconds),
    ...wholeNumber(300, 3650 * DAY),
  },
  LOG_LEVEL: {
    group: 'Logging',
    label: 'Log level',
    description: 'The least important messages worth recording. Use debug to chase a problem.',
    kind: 'choice',
    choices: LOG_LEVELS,
    current: () => getLogBufferStats().level,
    parse: (raw) => {
      if (!LOG_LEVELS.includes(raw as LogLevel)) {
        throw new Error(`must be one of ${LOG_LEVELS.join(', ')}`);
      }
      return raw;
    },
  },
  LOG_BUFFER_SIZE: {
    group: 'Logging',
    label: 'Log lines kept in memory',
    description: 'What Settings → Advanced and the diagnostics API can look back through.',
    kind: 'number',
    current: () => String(getLogBufferStats().capacity),
    ...wholeNumber(0, MAX_BUFFER_SIZE),
  },
};

const NAMES = Object.keys(DEFINITIONS) as ServerSettingName[];

function sourceOf(name: ServerSettingName): ServerSetting['source'] {
  if (hasStoredValue(name)) return 'saved';
  return process.env[name]?.trim() ? 'environment' : 'default';
}

export function getServerSettings(): ServerSetting[] {
  return NAMES.map((name) => {
    const { current, parse: _parse, ...shown } = DEFINITIONS[name];
    return { name, ...shown, value: current(), source: sourceOf(name) };
  });
}

/** Settings decided before the server starts, for reference. */
export function getFixedServerSettings(): FixedServerSetting[] {
  const { dataDir, dbPath } = getServiceConfig();
  const uid = process.getuid?.();
  const gid = process.getgid?.();

  return [
    { name: 'PORT', description: 'Port the server listens on', value: process.env['PORT'] || '3000' },
    { name: 'DATA_DIR', description: 'Database and app files', value: dataDir },
    { name: 'DB_PATH', description: 'The database itself', value: dbPath },
    {
      name: 'LOG_FILE',
      description: 'Log file',
      value: getLogBufferStats().file ?? 'off',
    },
    {
      name: 'PUID / PGID',
      description: 'User and group the server runs as',
      value: uid === undefined ? 'unknown' : `${uid} / ${gid}`,
    },
    {
      name: 'UMASK',
      description: 'Permissions removed from new files',
      value: process.env['UMASK'] || 'not set',
    },
    {
      name: 'TZ',
      description: 'Time zone',
      value: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    {
      name: 'SHELVARR_ADMIN_API_TOKEN',
      description: 'Diagnostics API token',
      // Only ever whether it is there: whoever set it already has it.
      value: getEnvironmentAdminToken() ? 'set' : 'not set',
    },
  ];
}

/** Hand the logger its saved settings; it cannot read the database itself. */
export function applyLogSettings(): void {
  setLogLevel(storedText('LOG_LEVEL') as LogLevel | null);
  setLogBufferSize(storedNumber('LOG_BUFFER_SIZE'));
}

/** What was wrong with each rejected value, by setting name. */
export class InvalidServerSettingsError extends Error {
  constructor(readonly fields: Record<string, string>) {
    super(Object.values(fields).join('. '));
    this.name = 'InvalidServerSettingsError';
  }
}

/**
 * Save changes. Null, or an emptied box, drops the saved value and goes back
 * to the environment's.
 *
 * All or nothing: one bad value and none are saved.
 */
export function updateServerSettings(changes: Record<string, string | null>): ServerSetting[] {
  const accepted: Array<[ServerSettingName, StoredValue | null]> = [];
  const errors: Record<string, string> = {};

  for (const [key, raw] of Object.entries(changes)) {
    if (!Object.hasOwn(DEFINITIONS, key)) {
      errors[key] = `${key} cannot be changed here`;
      continue;
    }
    const name = key as ServerSettingName;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) {
      accepted.push([name, null]);
      continue;
    }
    try {
      const value = DEFINITIONS[name].parse(text);
      accepted.push([name, Array.isArray(value) && value.length === 0 ? null : value]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      errors[name] = `${DEFINITIONS[name].label} ${reason}`;
    }
  }

  if (Object.keys(errors).length > 0) throw new InvalidServerSettingsError(errors);

  getDb().transaction(() => {
    for (const [name, value] of accepted) setSetting(SERVER_SETTING_KEYS[name], value);
  })();

  applyLogSettings();
  log.info('Server settings changed', { settings: accepted.map(([name]) => name) });

  return getServerSettings();
}
