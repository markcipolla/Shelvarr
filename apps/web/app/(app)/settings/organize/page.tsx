import { getFormatPreferenceSetting, getOrganizeSettings, getSchedules } from '@/lib/actions/settings';
import { OrganizeTab } from '@/components/settings/OrganizeTab';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Books · Settings' };

export default async function OrganizeSettingsPage() {
  const [settings, schedules, formats] = await Promise.all([
    getOrganizeSettings(),
    getSchedules('books'),
    getFormatPreferenceSetting('books'),
  ]);

  return <OrganizeTab settings={settings} schedules={schedules} formats={formats} />;
}
