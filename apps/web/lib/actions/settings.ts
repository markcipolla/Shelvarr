'use server';

import { revalidatePath } from 'next/cache';
import { getSetting, setSetting, getAllSettings } from '@/lib/db';
import { getAllSourcesStatus, isConfigured } from '@/lib/services/metadata';

/** Metadata providers configurable on the Metadata Sources tab. */
export type MetadataSource = 'hardcover' | 'comicvine';

export interface MetadataSourceStatus {
  name: MetadataSource;
  displayName: string;
  /** What the source supplies metadata for, e.g. "Books". */
  mediaType: string;
  configured: boolean;
  requiresApiKey: boolean;
  apiKeyUrl?: string;
  /** Whether the stored key can be checked against the live API. */
  canTest: boolean;
}

export async function getSettings() {
  return getAllSettings();
}

export async function getSourcesStatus(): Promise<MetadataSourceStatus[]> {
  const { comicLibrary } = await import('@shelvarr/services');

  const bookSources = await getAllSourcesStatus();
  const comicVineConfigured = await comicLibrary.isComicVineConfigured();

  return [
    ...bookSources.map((source) => ({
      ...source,
      mediaType: 'Books',
      canTest: false,
    })),
    {
      name: 'comicvine' as const,
      displayName: 'ComicVine',
      mediaType: 'Comics',
      configured: comicVineConfigured,
      requiresApiKey: true,
      apiKeyUrl: 'https://comicvine.gamespot.com/api/',
      canTest: true,
    },
  ];
}

export async function setApiKey(source: MetadataSource, apiKey: string) {
  const key = `${source}_api_key`;
  setSetting(key, apiKey);

  revalidatePath('/settings');
  if (source === 'comicvine') revalidatePath('/comics');
  return { success: true };
}

export async function getApiKey(source: MetadataSource): Promise<string | null> {
  const key = `${source}_api_key`;
  return getSetting<string>(key, null);
}

export async function testSourceConnection(source: MetadataSource) {
  if (source === 'comicvine') {
    return testComicVineConnection();
  }

  if (source !== 'hardcover') {
    return { success: false, error: 'Unknown source' };
  }

  if (!isConfigured()) {
    return { success: false, error: 'Hardcover API key not configured' };
  }

  // TODO: Add actual connection test for Hardcover
  return { success: true };
}

/**
 * Check if Hardcover API is configured
 */
export async function isHardcoverConfigured(): Promise<boolean> {
  return isConfigured();
}

/**
 * Pull the user's Hardcover reading statuses (want to read / reading / read)
 * into the local cache so they surface on book cards and the home rows.
 */
export async function syncHardcoverStatus(): Promise<{
  success: boolean;
  synced?: number;
  error?: string;
}> {
  const { hardcover } = await import('@/lib/services/metadata');
  const result = await hardcover.syncReadingStatusesFromHardcover();
  if (result.success) {
    revalidatePath('/');
    revalidatePath('/books');
    revalidatePath('/settings');
  }
  return result;
}

// Organize settings
import { DEFAULT_ORGANIZE_TEMPLATE, DEFAULT_STANDALONE_TEMPLATE, previewReorganization } from '@/lib/services/organizer';
import type { ReorgPreviewItem } from '@/lib/services/organizer';

export async function getOrganizeSettings(): Promise<{ template: string; standaloneTemplate: string; autoRun: boolean }> {
  const template = await getSetting<string>('organize_template', DEFAULT_ORGANIZE_TEMPLATE);
  const standaloneTemplate = await getSetting<string>('organize_standalone_template', DEFAULT_STANDALONE_TEMPLATE);
  const autoRun = await getSetting<boolean>('organize_auto_run', true);
  return {
    template: template ?? DEFAULT_ORGANIZE_TEMPLATE,
    standaloneTemplate: standaloneTemplate ?? DEFAULT_STANDALONE_TEMPLATE,
    autoRun: autoRun ?? true,
  };
}

function validateTemplate(template: string): string | null {
  if (!template || template.trim().length === 0) {
    return 'Template cannot be empty';
  }
  const normalized = template
    .replace(/\{\{(\w+)\}\}/g, '{$1}')
    .replace(/\{series_name\}/g, '{series}')
    .replace(/\{series_number\}/g, '{number}')
    .replace(/\{extension\}/g, '{ext}');

  if (!/\{title\}/.test(normalized)) {
    return 'Template must contain {title}';
  }
  if (!/\{ext\}/.test(normalized) && !/\.[a-z0-9]+$/i.test(template.trim())) {
    return 'Template must contain {ext} or end with a literal extension';
  }
  if (template.startsWith('/')) {
    return 'Template must not start with /';
  }
  if (template.includes('..')) {
    return 'Template must not contain ..';
  }
  return null;
}

export async function setOrganizeSettings(
  template: string,
  standaloneTemplate: string,
  autoRun: boolean,
): Promise<{ success: true } | { error: string }> {
  const error = validateTemplate(template) ?? validateTemplate(standaloneTemplate);
  if (error) return { error };

  setSetting('organize_template', template);
  setSetting('organize_standalone_template', standaloneTemplate);
  setSetting('organize_auto_run', autoRun);

  revalidatePath('/settings');
  revalidatePath('/settings/organize');
  return { success: true };
}

export async function previewOrganizeForLibrary(
  libraryId: number,
): Promise<ReorgPreviewItem[]> {
  const { template, standaloneTemplate } = await getOrganizeSettings();
  return previewReorganization(libraryId, { template, standaloneTemplate });
}

// ---------------------------------------------------------------------------
// Comics: library root folders
//
// The ComicVine API key itself lives with the other metadata providers, on the
// Metadata Sources tab — see getSourcesStatus/setApiKey above.
// ---------------------------------------------------------------------------

export async function getComicsSettings() {
  const { comicLibrary } = await import('@shelvarr/services');

  // Root folders are comic libraries now; they're managed on /libraries.
  return { hasApiKey: await comicLibrary.isComicVineConfigured() };
}

/** Which ComicVine date ComicVine issues are dated by. */
export async function getComicVineDateType(): Promise<string> {
  return (await getSetting<string>('comicvine_date_type', 'cover_date')) ?? 'cover_date';
}

export async function setComicVineDateType(dateType: string) {
  setSetting('comicvine_date_type', dateType);

  revalidatePath('/settings');
  revalidatePath('/comics');
  return { success: true };
}

/** Verify the stored ComicVine key with the cheapest call the API allows. */
export async function testComicVineConnection() {
  const { comicLibrary } = await import('@shelvarr/services');

  try {
    const client = await comicLibrary.getComicVine();
    return (await client.testKey())
      ? { success: true }
      : { success: false, error: 'ComicVine rejected the API key' };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Connection failed',
    };
  }
}

/**
 * Kick off a library import scan. Returns the task id so the UI can follow it
 * on the tasks page — it makes one ComicVine search per folder it does not
 * already recognise, so a large library takes minutes.
 *
 * One scan at a time: a second one would ask ComicVine the same questions out
 * of the same hourly budget.
 */
export async function startComicLibraryImport(path: string) {
  const { queue } = await import('@shelvarr/services');
  const { task, alreadyRunning } = queue.enqueueOnce('comic_library_import', { path });
  revalidatePath('/settings');
  return { success: true, taskId: task.id, alreadyRunning };
}

// ---------------------------------------------------------------------------
// Favoured download formats
// ---------------------------------------------------------------------------

export type FormatMedia = 'books' | 'comics';

export interface FormatPreferenceView {
  /** The favoured formats, best first. */
  formats: string[];
  /** The regular choices to offer; `formats` may hold custom ones besides. */
  options: string[];
}

export async function getFormatPreferenceSetting(
  media: FormatMedia
): Promise<FormatPreferenceView> {
  const { formatPreference } = await import('@shelvarr/services');
  return {
    formats: formatPreference.getFormatPreference(media),
    options: [...formatPreference.COMMON_FORMATS[media]],
  };
}

/** Save the order. An empty list goes back to the default. */
export async function setFormatPreferenceSetting(
  media: FormatMedia,
  formats: string[]
): Promise<{ success: true; formats: string[] } | { success: false; error: string }> {
  const { formatPreference } = await import('@shelvarr/services');

  if (!formatPreference.COMMON_FORMATS[media]) {
    return { success: false, error: 'Unknown media type' };
  }

  const list = formatPreference.parseFormatList(formats.join(','));
  const invalid = list.filter((format) => !formatPreference.isPlausibleFormat(format));
  if (invalid.length > 0) {
    return { success: false, error: `Not a file extension: ${invalid.join(', ')}` };
  }

  setSetting(formatPreference.formatPreferenceKey(media), list.join(', '));
  revalidatePath(media === 'books' ? '/settings/organize' : '/settings/comics');
  return { success: true, formats: formatPreference.getFormatPreference(media) };
}

// ---------------------------------------------------------------------------
// Recurring jobs
// ---------------------------------------------------------------------------

export type ScheduleCategory = 'books' | 'comics' | 'system';

/** Every tab that lists recurring jobs goes stale together. */
function revalidateScheduleTabs() {
  revalidatePath('/settings/comics');
  revalidatePath('/settings/organize');
  // Advanced lists the backup job.
  revalidatePath('/settings/advanced');
  revalidatePath('/tasks');
}

export interface ScheduleView {
  name: string;
  description: string;
  intervalSeconds: number;
  nextRun: number;
  lastRun: number | null;
  enabled: boolean;
  category: ScheduleCategory;
}

/**
 * Recurring jobs, optionally narrowed to the tab asking for them.
 */
export async function getSchedules(category?: ScheduleCategory): Promise<ScheduleView[]> {
  const { scheduler } = await import('@shelvarr/services');

  scheduler.ensureDefaultSchedules();
  return scheduler
    .listSchedules()
    .filter((schedule) => !category || schedule.category === category)
    .map((schedule) => ({
      name: schedule.name,
      description: schedule.description,
      intervalSeconds: schedule.intervalSeconds,
      nextRun: schedule.nextRun,
      lastRun: schedule.lastRun,
      enabled: schedule.enabled,
      category: schedule.category,
    }));
}

export async function setScheduleEnabledAction(name: string, enabled: boolean) {
  const { scheduler } = await import('@shelvarr/services');

  try {
    scheduler.setScheduleEnabled(name, enabled);
    revalidateScheduleTabs();
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to update schedule',
    };
  }
}

export async function setScheduleIntervalAction(name: string, intervalSeconds: number) {
  const { scheduler } = await import('@shelvarr/services');

  try {
    scheduler.setScheduleInterval(name, intervalSeconds);
    revalidateScheduleTabs();
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to update interval',
    };
  }
}

/** Run a scheduled job now, leaving its timetable alone. */
export async function runScheduleNowAction(name: string) {
  const { scheduler } = await import('@shelvarr/services');

  try {
    const taskId = scheduler.runScheduleNow(name);
    revalidateScheduleTabs();
    return { success: true, taskId };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to run job',
    };
  }
}
