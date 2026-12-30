import { getSetting } from '@shelvarr/db';

/**
 * Settings keys that override an environment variable, by variable name.
 *
 * The same bargain as the SMTP and accounts settings: the environment gives
 * the starting value, and once an admin saves one in Settings → Server the
 * stored answer wins. Null (or no row) means "whatever the environment says".
 */
export const SERVER_SETTING_KEYS = {
  LIBRARY_ROOT: 'server_library_root',
  GETCOMICS_URL: 'server_getcomics_url',
  GETCOMICS_DOWNLOAD_DIR: 'server_getcomics_download_dir',
  GETCOMICS_HOST_PREFERENCE: 'server_getcomics_host_preference',
  GETCOMICS_RENAME: 'server_getcomics_rename',
  SCHEDULER_ENABLED: 'server_scheduler_enabled',
  LOG_LEVEL: 'server_log_level',
  LOG_BUFFER_SIZE: 'server_log_buffer_size',
  SHELVARR_LOGIN_CODE_TTL: 'server_login_code_ttl',
  SHELVARR_SESSION_TTL: 'server_session_ttl',
  SHELVARR_NATIVE_SESSION_TTL: 'server_native_session_ttl',
} as const;

export type ServerSettingName = keyof typeof SERVER_SETTING_KEYS;

/**
 * Read an override, or null. A database that cannot be read has no override to
 * honour, so the error is swallowed and the environment applies.
 */
function stored(name: ServerSettingName): unknown {
  try {
    return getSetting(SERVER_SETTING_KEYS[name], null) ?? null;
  } catch {
    return null;
  }
}

export function storedText(name: ServerSettingName): string | null {
  const value = stored(name);
  return typeof value === 'string' && value ? value : null;
}

export function storedFlag(name: ServerSettingName): boolean | null {
  const value = stored(name);
  return typeof value === 'boolean' ? value : null;
}

export function storedNumber(name: ServerSettingName): number | null {
  const value = stored(name);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function storedList(name: ServerSettingName): string[] | null {
  const value = stored(name);
  return Array.isArray(value) && value.length > 0 ? value.map(String) : null;
}

export function hasStoredValue(name: ServerSettingName): boolean {
  return stored(name) !== null;
}
