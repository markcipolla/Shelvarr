/**
 * Which file formats to favour when a search offers a choice.
 *
 * One ordered list each (stored comma-separated) for books and comics, edited in
 * Settings. It is a preference, never a filter: a format that isn't listed
 * ranks last but is still taken when it is all there is.
 */

import { getSetting } from '@shelvarr/db';

export type FormatMedia = 'books' | 'comics';

export const DEFAULT_FORMAT_PREFERENCE: Record<FormatMedia, string> = {
  books: 'epub, mobi, azw3, pdf',
  comics: 'cbz, cbr, pdf',
};

/** Offered as choices in Settings — the ones the scanners pick up. Others can be typed in. */
export const COMMON_FORMATS: Record<FormatMedia, readonly string[]> = {
  books: ['epub', 'pdf', 'mobi', 'azw', 'azw3', 'cbz', 'cbr'],
  comics: ['cbz', 'zip', 'cbr', 'rar', 'cb7', '7z', 'cbt', 'epub', 'pdf'],
};

const SETTING_KEYS: Record<FormatMedia, string> = {
  books: 'book_format_preference',
  comics: 'comic_format_preference',
};

function normaliseFormat(format: string): string {
  return format.trim().toLowerCase().replace(/^\./, '');
}

/** Split a comma-separated list into lowercase extensions, without repeats. */
export function parseFormatList(list: string): string[] {
  return [...new Set(list.split(',').map(normaliseFormat).filter(Boolean))];
}

/** Whether this could be a file extension at all, for entries typed by hand. */
export function isPlausibleFormat(format: string): boolean {
  return /^[a-z0-9]{1,10}$/.test(format);
}

export function formatPreferenceKey(media: FormatMedia): string {
  return SETTING_KEYS[media];
}

/** The configured order, best first; the default when none has been set. */
export function getFormatPreference(media: FormatMedia): string[] {
  const configured = parseFormatList(String(getSetting(SETTING_KEYS[media]) ?? ''));
  return configured.length > 0 ? configured : parseFormatList(DEFAULT_FORMAT_PREFERENCE[media]);
}

/** Position in the preference order, lower is better; unlisted formats tie for last. */
export function formatRank(extension: string, preference: string[]): number {
  const index = preference.indexOf(normaliseFormat(extension));
  return index === -1 ? preference.length : index;
}
