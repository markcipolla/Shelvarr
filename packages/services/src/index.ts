// Live updates: the in-process bus that background work announces itself on
export * as events from './events/index';
export type { DownloadEvent, LiveEvent, TaskEvent } from './events/index';

// Config initialization
export { initServiceConfig, getServiceConfig, loadConfigFromEnv } from './config';

// Comics
export { openComicArchive, extractComicImages, extractComicEntry } from './comics/archive';
export type { ComicArchiveResult, ExtractedImage } from './comics/archive';
export { parseComicInfo, readComicInfo, applyComicInfo } from './comics/comicinfo';
export type { ComicInfo } from './comics/comicinfo';
export { ensureIssuePagesExtracted, getIssuePagePath, PdfNotPaginatedError } from './comics/pages';
export type { EnsurePagesOptions, IssuePages, PageDimensions } from './comics/pages';
export * as getcomics from './comics/getcomics/index';
export * as comicvine from './comics/comicvine/index';
export * as comicLibrary from './comics/library';
export * as comicNaming from './comics/naming';
export * as comicScan from './comics/scan';
export * as comicRename from './comics/rename';
export * as comicDuplicateFiles from './comics/duplicate-files';
export * as comicLibraryImport from './comics/import-library';
export { ensureImportable, importComicDownload, resolveImportTarget } from './comics/import';
export * as comicDownloadEvents from './comics/download-events';
export { sweepComicScratch, DEFAULT_KEEP_FAILED_HOURS } from './comics/scratch';

// Services
export * as scanner from './scanner/index';
export * as library from './library/index';
export * as metadata from './metadata/index';
export * as hardcover from './metadata/hardcover';
export * as organizer from './organizer/index';
export * as queue from './queue/index';
export * as queueHandlers from './queue/handlers';
export * as scheduler from './queue/scheduler';
export * as downloads from './downloads/index';
export * as sourceStatus from './downloads/source-status';
export * as sourceLimits from './downloads/source-limits';
export * as bookDownloadEvents from './downloads/download-events';

// API response adapters
export * as apiResponse from './api-response';

// API auth
export { validateApiAuth } from './api-auth';

// Backups: database snapshots, kept locally and optionally at Backblaze
export * as backup from './backup/index';

// Admin diagnostics: logs, status, and the MCP server in front of them
export * as admin from './admin/index';

// Settings → Server: environment configuration, editable at runtime
export * as serverSettings from './server-settings/index';

// User accounts and passwordless authentication
export * as auth from './auth/index';
export {
  SESSION_COOKIE_NAME,
  AuthError,
  authenticateRequest,
  getAuthStatus,
  getRequestUser,
  isAuthEnabled,
} from './auth/index';
export type { RequestAuth, HeaderReader } from './auth/request';

// Whose read progress a request is looking at
export { getReadingUserId, SHARED_USER_ID } from './reading-user';

// Utils
export * as authors from './utils/authors';
export * as formatPreference from './utils/format-preference';
export * as logger from './utils/logger';
export * as sanitize from './utils/sanitize';
export { pace, paceSource, parseRetryAfter } from './utils/pacing';
export * from './constants';
