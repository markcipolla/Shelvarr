'use server';

import { revalidatePath } from 'next/cache';
import { auth, serverSettings } from '@shelvarr/services';
import type {
  FixedServerSetting,
  ServerSetting,
} from '@shelvarr/services/server-settings/index';
import '@/lib/config';
import { getCurrentUser } from '@/lib/auth';

/**
 * A server action is reachable by anyone holding a session, so the page being
 * admin-only is not a check on its own. With accounts off there is no user to
 * check, and the network has already been declared trusted.
 */
async function requireAdmin(): Promise<void> {
  if (!auth.isAuthEnabled()) return;
  const user = await getCurrentUser();
  if (!user || user.role !== 'admin') {
    throw new Error('Only an admin can do that');
  }
}

export async function getServerSettingsView(): Promise<{
  settings: ServerSetting[];
  fixed: FixedServerSetting[];
}> {
  await requireAdmin();
  return {
    settings: serverSettings.getServerSettings(),
    fixed: serverSettings.getFixedServerSettings(),
  };
}

export type SaveServerSettingsResult =
  | { ok: true; settings: ServerSetting[] }
  | { ok: false; errors: Record<string, string> };

/** Save changed values by variable name; null goes back to the environment's. */
export async function saveServerSettings(
  changes: Record<string, string | null>
): Promise<SaveServerSettingsResult> {
  await requireAdmin();
  try {
    const settings = serverSettings.updateServerSettings(changes);
    revalidatePath('/settings', 'layout');
    return { ok: true, settings };
  } catch (error) {
    if (error instanceof serverSettings.InvalidServerSettingsError) {
      return { ok: false, errors: error.fields };
    }
    throw error;
  }
}
