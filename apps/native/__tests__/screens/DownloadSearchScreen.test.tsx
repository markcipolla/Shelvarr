import React from 'react';
import { Linking } from 'react-native';
import { fireEvent, render } from '@testing-library/react-native';
import DownloadSearchScreen from '../../src/screens/DownloadSearchScreen';
import { searchDownloads } from '../../src/services/api/downloads';

jest.mock('../../src/services/api/downloads', () => ({
  searchDownloads: jest.fn(),
  queueDownload: jest.fn(),
  getDownloadSourceStatuses: jest.fn().mockResolvedValue([]),
}));
jest.mock('../../src/services/api/wanted', () => ({ updateWanted: jest.fn() }));
jest.mock('../../src/services/api/libraries', () => ({
  fetchLibraries: jest.fn().mockResolvedValue([]),
}));

const links = { zlibrary: 'https://z', annas: 'https://a', libgen: 'https://l' };
const props = {
  route: { params: { wantedBookId: 1, title: 'Dune', author: 'Frank Herbert' } },
} as any;

describe('DownloadSearchScreen BorrowBox link', () => {
  it('opens the library search when configured', async () => {
    const borrowbox = 'https://mylib.borrowbox.com/search?q=Dune';
    (searchDownloads as jest.Mock).mockResolvedValue({
      success: true,
      results: [],
      links: { ...links, borrowbox },
    });
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);

    const screen = render(<DownloadSearchScreen {...props} />);
    await screen.findByText('BorrowBox', {}, { timeout: 4000 });
    fireEvent.press(screen.getByText('BorrowBox'));
    expect(open).toHaveBeenCalledWith(borrowbox);
  });

  it('is hidden when no library is configured', async () => {
    (searchDownloads as jest.Mock).mockResolvedValue({ success: true, results: [], links });
    const screen = render(<DownloadSearchScreen {...props} />);
    await screen.findByText('LibGen', {}, { timeout: 4000 });
    expect(screen.queryByText('BorrowBox')).toBeNull();
  });
});
