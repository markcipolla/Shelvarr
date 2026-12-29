import type { AppConfig } from '@shelvarr/types';
import { join } from 'path';

import { storedFlag, storedList, storedText } from './server-settings/stored';

let _config: AppConfig | null = null;

/**
 * Read the server's configuration from the environment.
 *
 * The one place an env var becomes config: the web app hands the result to
 * `initServiceConfig`, and `getServiceConfig` falls back to it when nothing has.
 */
export function loadConfigFromEnv(): AppConfig {
  const dataDir = process.env['DATA_DIR'] || process.cwd() + '/data';
  return {
    dataDir,
    dbPath: process.env['DB_PATH'] || join(dataDir, 'shelvarr.db'),
    libraryRoot: process.env['LIBRARY_ROOT'] || '/libraries',
    supportedExtensions: ['.epub', '.pdf', '.mobi', '.azw', '.azw3', '.cbz', '.cbr'],
    getcomics: {
      baseUrl: process.env['GETCOMICS_URL'] || 'https://getcomics.org',
      downloadDir: process.env['GETCOMICS_DOWNLOAD_DIR'] || join(dataDir, 'downloads'),
      hostPreference: (process.env['GETCOMICS_HOST_PREFERENCE'] || 'getcomics,pixeldrain')
        .split(',')
        .map((host) => host.trim())
        .filter(Boolean),
      renameDownloadedFiles: process.env['GETCOMICS_RENAME'] !== 'false',
    },
  };
}

/**
 * Initialize the service config. Must be called before using any service.
 */
export function initServiceConfig(config: AppConfig): void {
  _config = config;
}

/**
 * Get the current service config, reading the environment if nothing has been
 * initialized.
 *
 * Values saved in Settings → Server are laid over it on every call, so a
 * change applies to the next thing that asks rather than the next restart.
 */
export function getServiceConfig(): AppConfig {
  if (!_config) _config = loadConfigFromEnv();
  const { getcomics } = _config;
  return {
    ..._config,
    libraryRoot: storedText('LIBRARY_ROOT') ?? _config.libraryRoot,
    getcomics: {
      baseUrl: storedText('GETCOMICS_URL') ?? getcomics.baseUrl,
      downloadDir: storedText('GETCOMICS_DOWNLOAD_DIR') ?? getcomics.downloadDir,
      hostPreference: storedList('GETCOMICS_HOST_PREFERENCE') ?? getcomics.hostPreference,
      renameDownloadedFiles: storedFlag('GETCOMICS_RENAME') ?? getcomics.renameDownloadedFiles,
    },
  };
}
