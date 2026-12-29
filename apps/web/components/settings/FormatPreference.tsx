'use client';

import { useState } from 'react';
import { setFormatPreferenceSetting, type FormatMedia } from '@/lib/actions/settings';

const BLURB: Record<FormatMedia, string> = {
  books:
    'When a search finds a book in several formats, the one nearest the start of this list is downloaded.',
  comics:
    'When GetComics offers an issue in several formats, the one nearest the start of this list is downloaded. Files are kept as they arrive, not converted.',
};

/** The ordered list of favoured download formats, on the Books and Comics tabs. */
export function FormatPreference({
  media,
  initialValue,
}: {
  media: FormatMedia;
  initialValue: string;
}) {
  const [value, setValue] = useState(initialValue);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const handleSave = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    const result = await setFormatPreferenceSetting(media, value);
    if (result.success) {
      setValue(result.value);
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
        {BLURB[media]} Anything not listed is still used when there is nothing better. Leave blank
        for the default.
      </p>

      <form onSubmit={handleSave} className="flex items-start gap-2">
        <input
          type="text"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          aria-label="Favoured formats, best first, separated by commas"
          spellCheck={false}
          className="w-full bg-shelvarr-surface border border-shelvarr-border rounded-lg px-3 py-2 text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500"
        />
        <button
          type="submit"
          disabled={saving}
          className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </form>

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
