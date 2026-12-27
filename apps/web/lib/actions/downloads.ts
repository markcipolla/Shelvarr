'use server';

import { revalidatePath } from 'next/cache';
import {
  searchAllSources,
  searchSource,
  getSearchLinks,
  parseBorrowBoxLibrary,
  type SearchLinks,
  getSourceStatuses,
  refreshSourceStatuses,
  checkSourceHealth,
  getParserHealth,
  type DownloadResult,
  type DownloadSource,
  parseProxyUrl,
  DEFAULT_USER_AGENT,
  type SourceStatus,
  type BlockedSource,
  type ParserHealth,
} from '@/lib/services/downloads';
import {
  getDownloadSourceConfigs,
  getDownloadSourceConfig,
  isSourceEnabled,
  upsertDownloadSourceConfig,
  MIRRORED_SOURCES,
  normaliseMirrorDomain,
  getSourceMirrors,
  addSourceMirror,
  setSourceMirrorEnabled,
  deleteSourceMirror,
  moveSourceMirror,
  getSourceNetworkSettings,
  setSourceNetworkSettings,
  getFlareSolverrConfig,
  setFlareSolverrConfig,
  getBorrowBoxLibrary,
  setBorrowBoxLibrary,
  type DownloadSourceConfig,
  type SourceMirror,
  type FlareSolverrConfig,
} from '@/lib/db';
import { authenticateZLibrary } from '@/lib/services/downloads/zlibrary';
import { enqueueTask } from '@/lib/services/queue';

// Types are re-exported from the service layer for consumers
// Import types directly from '@/lib/services/downloads' or '@/lib/db' instead

/**
 * Search all download sources for a book
 */
export async function searchDownloads(
  query: string,
  options?: { isbn?: string; sources?: DownloadSource[] }
): Promise<{
  success: boolean;
  results?: DownloadResult[];
  blockedSources?: BlockedSource[];
  error?: string;
}> {
  try {
    const { results, blockedSources } = await searchAllSources(query, options);
    return { success: true, results, blockedSources };
  } catch (error) {
    console.error('Error searching downloads:', error);
    return { success: false, error: 'Search failed' };
  }
}

/**
 * Search a specific download source
 */
export async function searchDownloadSource(
  source: DownloadSource,
  query: string,
  options?: { isbn?: string }
): Promise<{
  success: boolean;
  results?: DownloadResult[];
  blockedSources?: BlockedSource[];
  error?: string;
}> {
  try {
    const { results, blockedSources } = await searchSource(source, query, options);
    return { success: true, results, blockedSources };
  } catch (error) {
    console.error(`Error searching ${source}:`, error);
    return { success: false, error: `Search on ${source} failed` };
  }
}

/**
 * Get search links for all sources (no API calls, instant)
 */
export async function getDownloadSearchLinks(query: string): Promise<SearchLinks> {
  return getSearchLinks(query);
}

/**
 * Get current source statuses (cached)
 */
export async function getDownloadSourceStatuses(forceRefresh = false): Promise<SourceStatus[]> {
  return getSourceStatuses(forceRefresh);
}

/**
 * Refresh source statuses by probing each source
 */
export async function refreshDownloadSourceStatuses(): Promise<{ success: boolean }> {
  try {
    await refreshSourceStatuses();
    revalidatePath('/wanted');
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error refreshing source statuses:', error);
    return { success: false };
  }
}

/**
 * Check health of a specific source (direct check, not from cache)
 */
export async function checkDownloadSourceHealth(source: string): Promise<SourceStatus> {
  const status = await checkSourceHealth(source);
  revalidatePath('/settings');
  return status;
}

/**
 * Get each shadow-library source's consecutive structural-parse-failure
 * streak (in-memory, process-local — see `getParserHealth`). Used to flag a
 * source that keeps failing to return a recognisable page — a markup change
 * or a mirror that has gone away.
 */
export async function getDownloadParserHealth(): Promise<ParserHealth[]> {
  return getParserHealth();
}

/**
 * Strip the actual secret out of a config row before it leaves the server.
 *
 * These are server actions, so whatever they return is serialized to the
 * browser. The UI only ever asks whether a source has credentials, never what
 * they are, and there is no reason to ship a Z-Library password to a page —
 * encrypting the column would be a thin victory if the plaintext went over
 * the wire on every render of Settings.
 */
function withoutSecrets(config: DownloadSourceConfig): DownloadSourceConfig {
  // A placeholder, not the value: callers only check whether it is null.
  return { ...config, credentials: config.credentials ? 'configured' : null };
}

/**
 * Get download source configurations
 */
export async function getDownloadConfigs(): Promise<DownloadSourceConfig[]> {
  return getDownloadSourceConfigs().map(withoutSecrets);
}

/**
 * Get configuration for a specific source
 */
export async function getDownloadConfig(source: string): Promise<DownloadSourceConfig | null> {
  const config = getDownloadSourceConfig(source);
  return config ? withoutSecrets(config) : null;
}

/**
 * Read a source's proxy and User-Agent (Settings -> Download Sources).
 *
 * The proxy URL is returned as stored, password and all: it is the operator's
 * own setting on an admin-only page, and a field they cannot read back is a
 * field they cannot correct.
 */
export async function getDownloadSourceNetwork(source: string): Promise<{
  proxyUrl: string;
  userAgent: string;
  defaultUserAgent: string;
}> {
  const settings = getSourceNetworkSettings(source);
  return {
    proxyUrl: settings.proxyUrl ?? '',
    userAgent: settings.userAgent ?? '',
    defaultUserAgent: DEFAULT_USER_AGENT,
  };
}

/**
 * Set a source's proxy and User-Agent. Empty strings clear them.
 *
 * The proxy URL is parsed before it is stored, so a typo fails here rather
 * than silently later, in the middle of a download, as a connection error.
 */
export async function saveDownloadSourceNetwork(
  source: string,
  settings: { proxyUrl: string; userAgent: string }
): Promise<{ success: boolean; error?: string }> {
  const proxyUrl = settings.proxyUrl.trim();
  const userAgent = settings.userAgent.trim();

  if (proxyUrl) {
    try {
      parseProxyUrl(proxyUrl);
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  }

  try {
    setSourceNetworkSettings(source, {
      proxyUrl: proxyUrl || null,
      userAgent: userAgent || null,
    });
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error(`Error saving network settings for ${source}:`, error);
    return { success: false, error: 'Failed to save network settings' };
  }
}

// ============ Mirror domains (E1-1) ============
//
// Shadow libraries rotate domains. Mirrors live in the `source_mirrors`
// table rather than a code constant, so following a rotation is an edit in
// Settings -> Download Sources, not a new release. Search and download read
// the table on every call, so a mirror added here is live immediately — no
// restart, nothing to invalidate.

/** Every configured mirror, for the Settings UI. */
export async function getSourceMirrorList(): Promise<SourceMirror[]> {
  return getSourceMirrors();
}

/**
 * Add a mirror domain to a source. Accepts what someone is likely to paste
 * — a full URL, mixed case — and stores the bare hostname.
 */
export async function addDownloadSourceMirror(
  source: string,
  domain: string
): Promise<{ success: boolean; error?: string }> {
  if (!MIRRORED_SOURCES.includes(source)) {
    return { success: false, error: `${source} doesn't use mirror domains` };
  }

  const normalised = normaliseMirrorDomain(domain);
  if (!normalised) {
    return { success: false, error: `"${domain}" isn't a valid domain` };
  }

  try {
    addSourceMirror(source, normalised);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error adding source mirror:', error);
    return { success: false, error: 'Failed to add mirror' };
  }
}

/** Turn a mirror off without forgetting it, or back on again. */
export async function toggleDownloadSourceMirror(
  id: number,
  enabled: boolean
): Promise<{ success: boolean; error?: string }> {
  try {
    setSourceMirrorEnabled(id, enabled);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error toggling source mirror:', error);
    return { success: false, error: 'Failed to update mirror' };
  }
}

export async function removeDownloadSourceMirror(
  id: number
): Promise<{ success: boolean; error?: string }> {
  try {
    deleteSourceMirror(id);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error removing source mirror:', error);
    return { success: false, error: 'Failed to remove mirror' };
  }
}

/** Move a mirror up or down its source's preference order. */
export async function reorderDownloadSourceMirror(
  id: number,
  direction: 'up' | 'down'
): Promise<{ success: boolean; error?: string }> {
  try {
    moveSourceMirror(id, direction);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error reordering source mirror:', error);
    return { success: false, error: 'Failed to reorder mirror' };
  }
}

/**
 * Update download source configuration
 */
export async function updateDownloadConfig(
  source: string,
  enabled: boolean,
  credentials?: Record<string, string>
): Promise<{ success: boolean; error?: string }> {
  try {
    upsertDownloadSourceConfig(source, enabled, credentials);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error updating download config:', error);
    return { success: false, error: 'Failed to update configuration' };
  }
}

/**
 * Enable or disable a download source
 */
export async function toggleDownloadSource(
  source: string,
  enabled: boolean
): Promise<{ success: boolean; error?: string }> {
  try {
    const existing = getDownloadSourceConfig(source);
    const credentials = existing?.credentials ? JSON.parse(existing.credentials) : undefined;
    upsertDownloadSourceConfig(source, enabled, credentials);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error toggling download source:', error);
    return { success: false, error: 'Failed to toggle source' };
  }
}

/**
 * Save Z-Library credentials and authenticate
 */
export async function saveZLibraryCredentials(
  email: string,
  password: string
): Promise<{ success: boolean; error?: string }> {
  try {
    // Try to authenticate
    const authResult = await authenticateZLibrary(email, password);

    if (authResult) {
      // Save credentials with session tokens
      upsertDownloadSourceConfig('zlibrary', true, {
        email,
        password,
        remix_userid: authResult.remix_userid,
        remix_userkey: authResult.remix_userkey,
      });
      revalidatePath('/settings');
      return { success: true };
    }

    // Authentication failed, still save credentials but without tokens
    upsertDownloadSourceConfig('zlibrary', true, { email, password });
    revalidatePath('/settings');
    return { success: false, error: 'Authentication failed, credentials saved but downloads may not work' };
  } catch (error) {
    console.error('Error saving Z-Library credentials:', error);
    return { success: false, error: 'Failed to save credentials' };
  }
}

/**
 * Test connection to a download source
 */
export async function testDownloadSource(source: string): Promise<{
  success: boolean;
  status?: 'up' | 'down' | 'degraded';
  responseTime?: number;
  error?: string;
}> {
  try {
    const result = await checkSourceHealth(source);
    return {
      success: result.status === 'up' || result.status === 'degraded',
      status: result.status as 'up' | 'down' | 'degraded',
      responseTime: result.responseTime,
    };
  } catch (error) {
    console.error(`Error testing ${source}:`, error);
    return { success: false, error: `Failed to test ${source}` };
  }
}

/**
 * Clear Z-Library credentials
 */
export async function clearZLibraryCredentials(): Promise<{ success: boolean }> {
  try {
    upsertDownloadSourceConfig('zlibrary', true, undefined);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error('Error clearing Z-Library credentials:', error);
    return { success: false };
  }
}

/**
 * Save Anna's Archive's member API key (Settings -> Download Sources).
 *
 * Unlike Z-Library, Anna's Archive works with no credentials at all — the
 * free, scraped path (`getAnnasDownloadLinks`) — so this doesn't attempt any
 * authentication the way `saveZLibraryCredentials` does; it just stores the
 * key for `resolveAnnasDownload` to prefer over that scraped fallback.
 */
export async function saveAnnasApiKey(apiKey: string): Promise<{ success: boolean; error?: string }> {
  try {
    upsertDownloadSourceConfig('annas', true, { apiKey });
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error("Error saving Anna's Archive API key:", error);
    return { success: false, error: 'Failed to save API key' };
  }
}

/**
 * Clear Anna's Archive's member API key. Anna's stays usable afterwards via
 * the free scraped path — clearing the key doesn't disable the source.
 */
export async function clearAnnasApiKey(): Promise<{ success: boolean }> {
  try {
    upsertDownloadSourceConfig('annas', true, undefined);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    console.error("Error clearing Anna's Archive API key:", error);
    return { success: false };
  }
}

/**
 * Queue a download task
 */
export async function queueDownload(data: {
  source: 'libgen' | 'annas' | 'zlibrary';
  md5: string;
  title: string;
  author: string;
  extension: string;
  libraryId: number;
  wantedBookId?: number;
}): Promise<{ success: boolean; taskId?: number; error?: string }> {
  try {
    if (!data.source || !data.md5 || !data.libraryId) {
      return { success: false, error: 'Missing required fields' };
    }

    // Say so now rather than queueing a task the download handler will only
    // reject when it runs.
    if (!isSourceEnabled(data.source)) {
      return {
        success: false,
        error: `${data.source} is disabled. Turn it on in Settings → Download sources.`,
      };
    }

    const task = enqueueTask('download', {
      source: data.source,
      md5: data.md5,
      title: data.title,
      author: data.author,
      extension: data.extension,
      libraryId: data.libraryId,
      wantedBookId: data.wantedBookId,
    });

    revalidatePath('/tasks');
    revalidatePath('/wanted');

    return { success: true, taskId: task.id };
  } catch (error) {
    console.error('Error queuing download:', error);
    return { success: false, error: 'Failed to queue download' };
  }
}

// ---------------------------------------------------------------------------
// Download queue (E2-5)
//
// The book equivalent of getComicDownloadQueue/cancelComicDownload/
// retryComicDownload/unblockComicLink in lib/actions/comics.ts, backing
// /downloads the way those back /comics/downloads.
// ---------------------------------------------------------------------------

export interface BookDownloadQueueView {
  downloads: Array<{
    id: number;
    title: string;
    author: string | null;
    source: string;
    state: string;
    progress: number;
    size: number | null;
    attempts: number;
    /** Fallback mirrors left to try if the current one dies. */
    alternates: number;
    error: string | null;
    createdAt: string;
    libraryId: number;
    libraryName: string | null;
  }>;
  history: Array<{
    id: number;
    title: string | null;
    author: string | null;
    source: string | null;
    success: boolean;
    downloadedAt: string;
  }>;
  blocklist: Array<{
    id: number;
    downloadUrl: string;
    title: string | null;
    reason: string;
    addedAt: string;
  }>;
}

/** The book download queue, recent history, and the blocklist. */
/**
 * How many downloads are queued or running, for the badge on the Books and
 * Comics index headers. Cheap enough to run on every index render.
 */
export async function getActiveDownloadCounts(): Promise<{ books: number; comics: number }> {
  const { countActiveDownloads } = await import('@/lib/db');
  return countActiveDownloads();
}

export async function getBookDownloadQueue(): Promise<BookDownloadQueueView> {
  const {
    getBookBlocklist,
    getBookDownloadHistory,
    getBookDownloads,
    query: dbQuery,
    sqlTimeToIso,
  } = await import('@/lib/db');

  const libraries = new Map(
    dbQuery<{ id: number; name: string }>('SELECT id, name FROM libraries').map((row) => [
      row.id,
      row.name,
    ])
  );

  return {
    downloads: getBookDownloads({ limit: 200 }).map((download) => ({
      id: download.id,
      title: download.title,
      author: download.author,
      source: download.source,
      state: download.state,
      progress: download.progress,
      size: download.size,
      attempts: download.attempts,
      alternates: download.alternateLinks.length,
      error: download.error,
      createdAt: download.createdAt,
      libraryId: download.libraryId,
      libraryName: libraries.get(download.libraryId) ?? null,
    })),
    history: (
      getBookDownloadHistory(25) as Array<{
        id: number;
        title: string | null;
        author: string | null;
        source: string | null;
        success: number;
        downloaded_at: string;
      }>
    ).map((entry) => ({
      id: entry.id,
      title: entry.title,
      author: entry.author,
      source: entry.source,
      success: entry.success === 1,
      downloadedAt: sqlTimeToIso(entry.downloaded_at),
    })),
    blocklist: getBookBlocklist(50).map((entry) => ({
      id: entry.id,
      downloadUrl: entry.downloadUrl,
      title: entry.title,
      reason: entry.reason,
      addedAt: entry.addedAt,
    })),
  };
}

/**
 * Cancel a download, or clear a finished one out of the queue.
 *
 * Mirrors `cancelComicDownload`: a download that is still running is marked
 * cancelled rather than deleted, so the running task notices at its next
 * progress checkpoint and stops.
 */
export async function cancelBookDownload(
  id: number
): Promise<{ success: boolean; error?: string }> {
  const { getBookDownload } = await import('@/lib/db');
  const { bookDownloadEvents } = await import('@shelvarr/services');

  const download = getBookDownload(id);
  if (!download) return { success: false, error: 'Download not found' };

  if (
    download.state === 'queued' ||
    download.state === 'downloading' ||
    download.state === 'importing'
  ) {
    bookDownloadEvents.setDownloadState(id, 'cancelled');
  } else {
    bookDownloadEvents.removeDownload(id);
  }

  revalidatePath('/downloads');
  return { success: true };
}

/**
 * Drive a download again from the top: attempts and progress cleared, state
 * back to queued, and a fresh task started.
 *
 * Mirrors `retryComicDownload`, re-enqueuing the same `download` task shape
 * `bookResumeHandler` uses to resume an interrupted download — carrying
 * `bookDownloadId` plus the row's own stored fields, so the task drives this
 * row (and its `.partial` file on disk) instead of starting a new one.
 */
export async function retryBookDownload(
  id: number
): Promise<{ success: boolean; error?: string }> {
  const { getBookDownload } = await import('@/lib/db');
  const { bookDownloadEvents, queue } = await import('@shelvarr/services');

  const download = getBookDownload(id);
  if (!download) return { success: false, error: 'Download not found' };

  if (
    download.state === 'downloading' ||
    download.state === 'importing' ||
    download.state === 'queued'
  ) {
    return { success: false, error: `Download is already ${download.state}` };
  }

  bookDownloadEvents.resetDownloadForRetry(id);
  queue.enqueueTask('download', {
    bookDownloadId: id,
    source: download.source,
    md5: download.md5,
    title: download.title,
    author: download.author,
    extension: download.extension,
    libraryId: download.libraryId,
    wantedBookId: download.wantedBookId ?? undefined,
  });

  revalidatePath('/downloads');
  return { success: true };
}

/** Let a previously-dead link be tried again. */
export async function unblockBookLink(id: number): Promise<{ success: boolean }> {
  const { removeFromBookBlocklist } = await import('@/lib/db');

  removeFromBookBlocklist(id);
  revalidatePath('/downloads');
  return { success: true };
}

export async function getFlareSolverrSettings(): Promise<FlareSolverrConfig> {
  return getFlareSolverrConfig();
}

export async function saveFlareSolverrSettings(
  config: FlareSolverrConfig
): Promise<{ success: boolean; error?: string }> {
  try {
    setFlareSolverrConfig(config);
    revalidatePath('/settings');
    return { success: true };
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
}

export async function testFlareSolverr(
  url: string
): Promise<{ success: boolean; version?: string; error?: string }> {
  // GET / reports readiness and version; /v1 is POST-only (405 on GET).
  const endpoint = url.replace(/\/$/, '') + '/';
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) {
      return { success: false, error: `HTTP ${response.status}` };
    }
    const body = await response.json().catch(() => null);
    return { success: true, version: body?.version };
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
}

export async function getBorrowBoxSettings(): Promise<string> {
  return getBorrowBoxLibrary();
}

/** Save the library's BorrowBox site; an empty value turns the link off. */
export async function saveBorrowBoxLibrary(
  input: string
): Promise<{ success: boolean; library?: string; error?: string }> {
  try {
    const library = input.trim() ? parseBorrowBoxLibrary(input) : '';
    if (library === null) {
      return {
        success: false,
        error: "Enter your library's BorrowBox address, like yourlibrary.borrowbox.com",
      };
    }
    setBorrowBoxLibrary(library);
    revalidatePath('/settings');
    return { success: true, library };
  } catch (error) {
    return { success: false, error: (error as Error).message };
  }
}
