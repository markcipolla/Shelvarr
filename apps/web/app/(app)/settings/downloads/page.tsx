import {
  getDownloadConfigs,
  getDownloadSourceStatuses,
  getSourceMirrorList,
  getFlareSolverrSettings,
  getBorrowBoxSettings,
} from '@/lib/actions/downloads';
import { DownloadSourcesTab } from '@/components/settings/DownloadSourcesTab';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Download Sources · Settings' };

export default async function DownloadSettingsPage() {
  const [downloadConfigs, downloadStatuses, mirrors, flareSolverr, borrowBoxLibrary] = await Promise.all([
    getDownloadConfigs(),
    getDownloadSourceStatuses(),
    getSourceMirrorList(),
    getFlareSolverrSettings(),
    getBorrowBoxSettings(),
  ]);

  return (
    <DownloadSourcesTab
      configs={downloadConfigs}
      statuses={downloadStatuses}
      mirrors={mirrors}
      flareSolverr={flareSolverr}
      borrowBoxLibrary={borrowBoxLibrary}
    />
  );
}
