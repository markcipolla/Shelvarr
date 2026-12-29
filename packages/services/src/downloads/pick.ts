/**
 * Choose which search result an unattended search should download.
 */

import { cleanBookTitle } from '../utils/search-query';
import { formatRank } from '../utils/format-preference';
import type { DownloadResult } from './index';

/** Lowercase words only, so punctuation and accents don't defeat a match. */
function words(text: string): string {
  const plain = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return ` ${plain.replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

/** 0 when title and author both fit; a wrong title is worse than a wrong author. */
function mismatch(result: DownloadResult, title: string, author: string | null): number {
  const wrongTitle = !words(result.title).includes(words(cleanBookTitle(title)));

  // Sources write "Jemisin, N.K." as often as "N.K. Jemisin", so compare the
  // surname. A source that names no author hasn't contradicted anything.
  const surname = words(author ?? '').trim().split(' ').pop();
  const listed = words(result.author ?? '');
  const authorKnown = listed.trim() !== '' && listed !== ' unknown ';
  const wrongAuthor = Boolean(surname) && authorKnown && !listed.includes(` ${surname} `);

  return (wrongTitle ? 2 : 0) + (wrongAuthor ? 1 : 0);
}

/**
 * The best result for a wanted book: the right book first, then the most
 * favoured format, then the order the search already put them in.
 *
 * Format comes after the match so that an epub of some other book never beats
 * a pdf of this one, but ahead of source status — a result in hand means the
 * source answered, whatever its last health check said.
 */
export function pickBookResult(
  results: DownloadResult[],
  book: { title: string; author: string | null },
  preference: string[]
): DownloadResult | null {
  const [best] = results
    .map((result) => ({
      result,
      mismatch: mismatch(result, book.title, book.author),
      format: formatRank(result.extension, preference),
    }))
    .sort((a, b) => a.mismatch - b.mismatch || a.format - b.format);
  return best?.result ?? null;
}
