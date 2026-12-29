import { getComicsSettings, getFormatPreferenceSetting, getSchedules } from '@/lib/actions/settings';
import { ComicsTab } from '@/components/settings/ComicsTab';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Comics · Settings' };

export default async function ComicsSettingsPage() {
  const [settings, schedules, formats] = await Promise.all([
    getComicsSettings(),
    getSchedules('comics'),
    getFormatPreferenceSetting('comics'),
  ]);

  return <ComicsTab settings={settings} schedules={schedules} formats={formats} />;
}
