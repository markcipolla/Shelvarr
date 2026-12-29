/** The favoured-format setting: parsing, ranking, and the action that saves it. */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

mock.module('next/cache', { namedExports: { revalidatePath: () => {} } });

const dir = mkdtempSync(join(tmpdir(), 'shelvarr-formats-'));
process.env['DATA_DIR'] = dir;
process.env['DB_PATH'] = join(dir, 'test.db');

const { initDatabase, closeDatabase } = await import('../../lib/db/index.js');
const { parseFormatList, formatRank } = await import('@shelvarr/services/utils/format-preference');
const { getFormatPreferenceSetting, setFormatPreferenceSetting } = await import(
  '../../lib/actions/settings.js'
);

describe('format preference', () => {
  before(() => initDatabase());
  after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });

  it('tidies the list and ranks unlisted formats last', () => {
    const list = parseFormatList(' .EPUB, pdf,,epub ');
    assert.deepStrictEqual(list, ['epub', 'pdf']);
    assert.strictEqual(formatRank('.Epub', list), 0);
    assert.strictEqual(formatRank('mobi', list), 2);
  });

  it('defaults to epub for books and cbz for comics', async () => {
    assert.strictEqual((await getFormatPreferenceSetting('books')).formats[0], 'epub');
    assert.strictEqual((await getFormatPreferenceSetting('comics')).formats[0], 'cbz');
  });

  it('saves each list separately, custom formats included, and resets on empty', async () => {
    const original = (await getFormatPreferenceSetting('books')).formats;
    assert.deepStrictEqual(await setFormatPreferenceSetting('books', ['.FB2', 'epub']), {
      success: true,
      formats: ['fb2', 'epub'],
    });
    assert.strictEqual((await getFormatPreferenceSetting('comics')).formats[0], 'cbz');

    const refused = await setFormatPreferenceSetting('books', ['not a format']);
    assert.ok(!refused.success && refused.error.includes('not a format'));
    assert.deepStrictEqual((await getFormatPreferenceSetting('books')).formats, ['fb2', 'epub']);

    await setFormatPreferenceSetting('books', []);
    assert.deepStrictEqual((await getFormatPreferenceSetting('books')).formats, original);
  });
});
