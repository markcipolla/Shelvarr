import { auth } from '@shelvarr/services';
import '@/lib/config';
import { requireAdmin } from '@/lib/auth';
import { getServerSettingsView } from '@/lib/actions/server-settings';
import { ServerTab } from '@/components/settings/ServerTab';

export const dynamic = 'force-dynamic';

export const metadata = { title: 'Server · Settings' };

export default async function ServerSettingsPage() {
  // The same "trusted network" allowance as the Advanced tab.
  if (auth.isAuthEnabled()) await requireAdmin();

  const { settings, fixed } = await getServerSettingsView();
  return <ServerTab initialSettings={settings} fixed={fixed} />;
}
