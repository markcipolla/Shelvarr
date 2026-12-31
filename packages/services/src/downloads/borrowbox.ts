/**
 * BorrowBox: library lending, reached through the borrower's own library.
 *
 * Link-only by design. Every library has its own catalogue at
 * https://<library>.borrowbox.com, and borrowing needs the reader's library
 * card in BorrowBox itself. There is no public API, so Shelvarr opens the
 * search there rather than reporting availability it can't know.
 */

import { getBorrowBoxLibrary } from '@shelvarr/db';

const BORROWBOX_DOMAIN = '.borrowbox.com';
const LIBRARY_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Reduce what someone typed or pasted (a library name, a hostname or a whole
 * catalogue URL) to the library's subdomain. Null if it isn't one.
 */
export function parseBorrowBoxLibrary(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  let library = trimmed;

  if (/[./:]/.test(trimmed)) {
    let host: string;
    try {
      host = new URL(/^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`).hostname;
    } catch {
      return null;
    }
    if (!host.endsWith(BORROWBOX_DOMAIN)) return null;
    library = host.slice(0, -BORROWBOX_DOMAIN.length);
  }

  // www is BorrowBox's own marketing site, not a library.
  return library !== 'www' && LIBRARY_PATTERN.test(library) ? library : null;
}

/** Search link for the configured library, or undefined if none is set. */
export function getBorrowBoxSearchUrl(query: string): string | undefined {
  const library = parseBorrowBoxLibrary(getBorrowBoxLibrary());
  if (!library) return undefined;
  return `https://${library}${BORROWBOX_DOMAIN}/search?q=${encodeURIComponent(query)}`;
}
