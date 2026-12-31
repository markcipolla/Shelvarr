'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { saveBorrowBoxLibrary } from '@/lib/actions/downloads';
import { useToast } from '@/components/ui/Toast';

export function BorrowBoxCard({ initialLibrary }: { initialLibrary: string }) {
  const router = useRouter();
  const toast = useToast();
  const [library, setLibrary] = useState(initialLibrary);
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    const result = await saveBorrowBoxLibrary(library);
    setSaving(false);
    if (result.success) {
      setLibrary(result.library ?? '');
      toast.success(result.library ? 'BorrowBox library saved' : 'BorrowBox turned off');
      router.refresh();
    } else {
      toast.error(result.error ?? 'Failed to save');
    }
  };

  return (
    <div className="bg-shelvarr-surface border border-shelvarr-border rounded-lg p-4 space-y-4">
      <div>
        <div className="font-medium text-white text-sm">BorrowBox</div>
        <div className="text-xs text-shelvarr-text-muted mt-0.5">
          Adds a link that searches your library&apos;s BorrowBox catalogue. You borrow and read in
          BorrowBox with your library card.
        </div>
      </div>

      <div className="space-y-1">
        <label htmlFor="borrowbox-library" className="text-xs font-medium text-shelvarr-text-muted">
          Library address
        </label>
        <input
          id="borrowbox-library"
          type="text"
          value={library}
          onChange={(e) => setLibrary(e.target.value)}
          placeholder="yourlibrary.borrowbox.com"
          className="w-full bg-shelvarr-bg border border-shelvarr-border rounded px-3 py-1.5 text-sm text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-shelvarr-primary"
        />
        <p className="text-xs text-shelvarr-text-muted">
          Paste the address of your library&apos;s BorrowBox site. Leave empty to hide the link.
        </p>
      </div>

      <button
        onClick={handleSave}
        disabled={saving}
        aria-label="Save BorrowBox library"
        className="bg-shelvarr-primary hover:bg-shelvarr-primary-hover text-white px-4 py-1.5 rounded text-sm font-medium transition-colors disabled:opacity-50"
      >
        {saving ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}
