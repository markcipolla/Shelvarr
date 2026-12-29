'use client';

import { useState } from 'react';
import {
  setFormatPreferenceSetting,
  type FormatMedia,
  type FormatPreferenceView,
} from '@/lib/actions/settings';

const BLURB: Record<FormatMedia, string> = {
  books: 'When a search finds a book in several formats, the first of these available is downloaded.',
  comics:
    'When GetComics offers an issue in several formats, the first of these available is downloaded. Files are kept as they arrive, not converted.',
};

const moveClass =
  'px-2 py-1.5 text-shelvarr-text-muted hover:text-white transition-colors disabled:opacity-30';

/**
 * The favoured download formats, on the Books and Comics tabs: pick from the
 * regular ones or type another, and put them in order.
 */
export function FormatPreference({
  media,
  initial,
}: {
  media: FormatMedia;
  initial: FormatPreferenceView;
}) {
  const [selected, setSelected] = useState(initial.formats);
  const [custom, setCustom] = useState('');
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const available = initial.options.filter((format) => !selected.includes(format));

  const change = (formats: string[]) => {
    setSelected(formats);
    setMessage(null);
  };

  const move = (index: number, by: -1 | 1) => {
    const next = [...selected];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    change(next);
  };

  const addCustom = (event: React.FormEvent) => {
    event.preventDefault();
    const format = custom.trim().toLowerCase().replace(/^\./, '');
    if (!/^[a-z0-9]{1,10}$/.test(format)) {
      setMessage({ ok: false, text: 'Enter one file extension, such as fb2.' });
      return;
    }
    if (!selected.includes(format)) change([...selected, format]);
    setCustom('');
  };

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);
    const result = await setFormatPreferenceSetting(media, selected);
    if (result.success) {
      setSelected(result.formats);
      setMessage({ ok: true, text: 'Formats saved.' });
    } else {
      setMessage({ ok: false, text: result.error });
    }
    setSaving(false);
  };

  return (
    <section>
      <h2 className="text-lg font-semibold text-white mb-1">Favoured formats</h2>
      <p className="text-shelvarr-text-muted mb-4 text-sm">
        {BLURB[media]} Anything not selected is still used when there is nothing better. Select none
        to go back to the default.
      </p>

      <div className="space-y-3">
        <ol aria-label="Selected formats, best first" className="flex flex-wrap gap-2">
          {selected.map((format, index) => (
            <li
              key={format}
              className="flex items-center bg-blue-600/20 border border-blue-500 rounded-lg text-sm"
            >
              <button
                type="button"
                onClick={() => move(index, -1)}
                disabled={saving || index === 0}
                aria-label={`Move ${format} earlier`}
                className={moveClass}
              >
                ←
              </button>
              <button
                type="button"
                aria-pressed="true"
                onClick={() => change(selected.filter((other) => other !== format))}
                disabled={saving}
                title={`Remove ${format}`}
                className="py-1.5 text-white"
              >
                {format}
              </button>
              <button
                type="button"
                onClick={() => move(index, 1)}
                disabled={saving || index === selected.length - 1}
                aria-label={`Move ${format} later`}
                className={moveClass}
              >
                →
              </button>
            </li>
          ))}
        </ol>

        <div className="flex flex-wrap items-center gap-2">
          {available.map((format) => (
            <button
              key={format}
              type="button"
              aria-pressed="false"
              onClick={() => change([...selected, format])}
              disabled={saving}
              title={`Add ${format}`}
              className="px-3 py-1.5 bg-shelvarr-surface border border-shelvarr-border hover:border-blue-500 text-shelvarr-text-muted hover:text-white rounded-lg text-sm transition-colors"
            >
              {format}
            </button>
          ))}
          <form onSubmit={addCustom} className="flex items-center gap-2">
            <input
              type="text"
              value={custom}
              onChange={(event) => setCustom(event.target.value)}
              disabled={saving}
              placeholder="Custom…"
              aria-label="Custom format"
              spellCheck={false}
              autoCapitalize="none"
              className="w-28 bg-shelvarr-surface border border-shelvarr-border rounded-lg px-3 py-1.5 text-sm text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500"
            />
            <button
              type="submit"
              disabled={saving || !custom.trim()}
              className="px-3 py-1.5 bg-shelvarr-surface border border-shelvarr-border hover:border-blue-500 text-white rounded-lg text-sm disabled:opacity-50"
            >
              Add
            </button>
          </form>
        </div>

        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save formats'}
        </button>
      </div>

      {message && (
        <p
          role="status"
          className={`mt-2 text-sm ${message.ok ? 'text-shelvarr-text-muted' : 'text-red-400'}`}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}
