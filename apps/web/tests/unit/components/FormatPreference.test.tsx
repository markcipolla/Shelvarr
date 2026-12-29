import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert';
import '../../../tests/setup-react.js';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

type Result = { success: true; formats: string[] } | { success: false; error: string };
const save = mock.fn(
  async (_media: string, formats: string[]): Promise<Result> => ({ success: true, formats })
);

mock.module('../../../lib/actions/settings.js', {
  namedExports: { setFormatPreferenceSetting: save },
});

const { FormatPreference } = await import('../../../components/settings/FormatPreference.js');

describe('FormatPreference', () => {
  afterEach(() => {
    cleanup();
    save.mock.resetCalls();
  });

  const INITIAL = { formats: ['epub', 'pdf'], options: ['epub', 'pdf', 'mobi'] };
  const click = (name: string) => userEvent.click(screen.getByRole('button', { name }));

  it('selects, deselects and reorders the regular formats', async () => {
    render(<FormatPreference media="books" initial={INITIAL} />);
    await click('mobi');
    await click('Move mobi earlier');
    await click('epub');
    await click('Save formats');

    await screen.findByText('Formats saved.');
    assert.deepStrictEqual(save.mock.calls[0]!.arguments, ['books', ['mobi', 'pdf']]);
    // Deselected, but still on offer.
    assert.strictEqual(
      screen.getByRole('button', { name: 'epub' }).getAttribute('aria-pressed'),
      'false'
    );
  });

  it('takes a custom format, once', async () => {
    render(<FormatPreference media="books" initial={INITIAL} />);
    const input = screen.getByLabelText('Custom format');
    await userEvent.type(input, '.FB2{Enter}');
    await userEvent.type(input, 'fb2{Enter}');
    await click('Save formats');

    await screen.findByText('Formats saved.');
    assert.deepStrictEqual(save.mock.calls[0]!.arguments[1], ['epub', 'pdf', 'fb2']);
  });

  it('refuses a custom entry that is not an extension', async () => {
    render(<FormatPreference media="books" initial={INITIAL} />);
    await userEvent.type(screen.getByLabelText('Custom format'), 'e pub{Enter}');
    await screen.findByText(/Enter one file extension/);
    assert.strictEqual(screen.queryByRole('button', { name: 'e pub' }), null);
  });
});
