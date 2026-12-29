import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert';
import '../../../tests/setup-react.js';
import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

type Result = { success: true; value: string } | { success: false; error: string };
const save = mock.fn(
  async (_media: string, _list: string): Promise<Result> => ({ success: true, value: 'pdf, epub' })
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

  it('saves the list and shows it as stored', async () => {
    render(<FormatPreference media="books" initialValue="epub, pdf" />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, 'PDF,.epub');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByText('Formats saved.');
    assert.deepStrictEqual(save.mock.calls[0]!.arguments, ['books', 'PDF,.epub']);
    assert.strictEqual(input.value, 'pdf, epub');
  });

  it('says why a list was refused, and keeps what was typed', async () => {
    save.mock.mockImplementationOnce(async () => ({ success: false, error: 'Unknown format: ebup.' }));
    render(<FormatPreference media="books" initialValue="ebup" />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await screen.findByText('Unknown format: ebup.');
    assert.strictEqual((screen.getByRole('textbox') as HTMLInputElement).value, 'ebup');
  });
});
