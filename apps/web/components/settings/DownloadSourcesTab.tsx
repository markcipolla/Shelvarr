'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  toggleDownloadSource,
  saveZLibraryCredentials,
  clearZLibraryCredentials,
  saveAnnasApiKey,
  clearAnnasApiKey,
  testDownloadSource,
  refreshDownloadSourceStatuses,
  getDownloadParserHealth,
  addDownloadSourceMirror,
  toggleDownloadSourceMirror,
  removeDownloadSourceMirror,
  reorderDownloadSourceMirror,
  saveDownloadSourceNetwork,
  saveFlareSolverrSettings,
  testFlareSolverr,
} from '@/lib/actions/downloads';
import type { DownloadSourceConfig, SourceMirror, FlareSolverrConfig } from '@/lib/db';
import type { SourceStatus, ParserHealth } from '@/lib/services/downloads';
import { SourceStatusBadge } from '@/components/wanted/SourceStatusBadge';
import { BorrowBoxCard } from './BorrowBoxCard';
import { useToast } from '@/components/ui/Toast';

interface DownloadSourcesTabProps {
  configs: DownloadSourceConfig[];
  statuses: SourceStatus[];
  mirrors: SourceMirror[];
  flareSolverr: FlareSolverrConfig;
  borrowBoxLibrary?: string;
}

type SourceCategory = 'ebook' | 'comic';

interface SourceInfo {
  name: string;
  displayName: string;
  description: string;
  category: SourceCategory;
  /** Whether downloads are unusable at all without credentials configured here. */
  requiresAuth: boolean;
  authFields?: { name: string; type: string; label: string }[];
}

const CATEGORIES: { id: SourceCategory; label: string; description: string }[] = [
  {
    id: 'ebook',
    label: 'Ebooks',
    description: 'Sources searched when finding and downloading books',
  },
  {
    id: 'comic',
    label: 'Comics',
    description: 'Sources searched when finding and downloading comic issues',
  },
];

// Only these rotate domains, so only they carry mirrors.
const SHADOW_LIBRARY_SOURCES = new Set(['zlibrary', 'annas', 'libgen']);

// Kept in sync with mirrorStatusKey in
// packages/services/src/downloads/mirrors.ts. Inlined rather than imported
// because that module reaches for the database, which a client component
// can't.
function mirrorStatusKey(source: string, domain: string): string {
  return `${source}:${domain}`;
}

const SOURCES: SourceInfo[] = [
  {
    name: 'zlibrary',
    displayName: 'Z-Library',
    description: 'Largest free e-book library. Authentication required for downloads.',
    category: 'ebook',
    requiresAuth: true,
    authFields: [
      { name: 'email', type: 'email', label: 'Email' },
      { name: 'password', type: 'password', label: 'Password' },
    ],
  },
  {
    name: 'annas',
    displayName: "Anna's Archive",
    description:
      'Search engine for shadow libraries. Works with no account via a scraped, Cloudflare-gated path; a member API key enables a faster, reliable download path instead.',
    category: 'ebook',
    requiresAuth: false,
    authFields: [{ name: 'apiKey', type: 'text', label: 'API Key (optional)' }],
  },
  {
    name: 'libgen',
    displayName: 'Library Genesis',
    description: 'Free access to scientific articles and books. No authentication required.',
    category: 'ebook',
    requiresAuth: false,
  },
  {
    name: 'getcomics',
    displayName: 'GetComics',
    description: 'Comic releases indexed by GetComics. No authentication required.',
    category: 'comic',
    requiresAuth: false,
  },
];

export function DownloadSourcesTab({
  configs,
  statuses,
  mirrors,
  flareSolverr,
  borrowBoxLibrary = '',
}: DownloadSourcesTabProps) {
  const router = useRouter();
  const [refreshing, setRefreshing] = useState(false);
  const [parserHealth, setParserHealth] = useState<ParserHealth[]>([]);

  useEffect(() => {
    getDownloadParserHealth().then(setParserHealth).catch(() => {});
  }, []);

  const handleRefreshStatuses = async () => {
    setRefreshing(true);
    await refreshDownloadSourceStatuses();
    router.refresh();
    setRefreshing(false);
  };

  const getConfig = (source: string) => configs.find((c) => c.source === source);
  const getStatus = (source: string) => statuses.find((s) => s.name === source);
  const getParserHealthFor = (source: string) => parserHealth.find((p) => p.source === source);
  const getMirrorsFor = (source: string) => mirrors.filter((m) => m.source === source);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-white">Download Sources</h2>
          <p className="text-sm text-shelvarr-text-muted mt-1">
            Configure sources for finding and downloading books and comics
          </p>
        </div>
        <button
          onClick={handleRefreshStatuses}
          disabled={refreshing}
          className="bg-shelvarr-surface border border-shelvarr-border hover:border-shelvarr-primary text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          {refreshing ? 'Refreshing...' : 'Refresh Status'}
        </button>
      </div>

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Library Lending</h3>
          <p className="text-sm text-shelvarr-text-muted mt-0.5">
            Look for wanted books at your local library
          </p>
        </div>
        <BorrowBoxCard initialLibrary={borrowBoxLibrary} />
      </section>

      {CATEGORIES.map((category) => {
        const sources = SOURCES.filter((source) => source.category === category.id);
        if (sources.length === 0) return null;

        return (
          <section key={category.id} className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {category.label}
              </h3>
              <p className="text-sm text-shelvarr-text-muted mt-0.5">
                {category.description}
              </p>
            </div>

            <div className="space-y-4">
              {sources.map((source) => (
                <SourceCard
                  key={source.name}
                  source={source}
                  config={getConfig(source.name)}
                  status={getStatus(source.name)}
                  parserHealth={getParserHealthFor(source.name)}
                  mirrors={getMirrorsFor(source.name)}
                  statuses={statuses}
                />
              ))}
            </div>
          </section>
        );
      })}

      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Bot Protection Bypass</h3>
          <p className="text-sm text-shelvarr-text-muted mt-0.5">
            Route blocked requests through a headless browser that solves Cloudflare challenges
          </p>
        </div>
        <FlareSolverrCard initialConfig={flareSolverr} />
      </section>
    </div>
  );
}

function SourceCard({
  source,
  config,
  status,
  parserHealth,
  mirrors,
  statuses,
}: {
  source: SourceInfo;
  config?: DownloadSourceConfig;
  status?: SourceStatus;
  parserHealth?: ParserHealth;
  mirrors: SourceMirror[];
  statuses: SourceStatus[];
}) {
  const router = useRouter();
  const toast = useToast();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});

  // Mirrors isSourceEnabled: no config row means off, for every source.
  const isEnabled = config?.enabled === 1;
  const hasCredentials = config?.credentials != null;
  const hasAuthFields = (source.authFields?.length ?? 0) > 0;
  const hasProxy = (config?.proxy_url ?? '') !== '';
  const fieldsFilled = source.authFields?.every((field) => fieldValues[field.name]) ?? false;
  // Only the shadow libraries rotate domains, so only they carry mirrors.
  const supportsMirrors = SHADOW_LIBRARY_SOURCES.has(source.name);

  const handleToggle = async () => {
    setLoading(true);
    await toggleDownloadSource(source.name, !isEnabled);
    router.refresh();
    setLoading(false);
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    const result = await testDownloadSource(source.name);
    setTestResult({
      success: result.success,
      message: result.success
        ? `Connection successful (${result.responseTime}ms)`
        : 'Connection failed',
    });
    setTesting(false);
  };

  // Z-Library's credentials (email/password) are authenticated up front, the
  // same way they always have been; Anna's Archive's is a bare API key with
  // nothing to authenticate — it's just stored for resolveAnnasDownload to
  // prefer over the free scraped path.
  const handleSaveCredentials = async () => {
    if (!fieldsFilled) return;
    setLoading(true);
    const result =
      source.name === 'zlibrary'
        ? await saveZLibraryCredentials(fieldValues.email!, fieldValues.password!)
        : await saveAnnasApiKey(fieldValues.apiKey!);
    if (result.success) {
      setFieldValues({});
      setExpanded(false);
      toast.success(source.name === 'zlibrary' ? 'Credentials saved' : 'API key saved');
    } else {
      toast.error(result.error || 'Failed to save');
    }
    router.refresh();
    setLoading(false);
  };

  const handleClearCredentials = async () => {
    if (!confirm('Clear saved credentials?')) return;
    setLoading(true);
    if (source.name === 'zlibrary') await clearZLibraryCredentials();
    else await clearAnnasApiKey();
    router.refresh();
    setLoading(false);
  };

  return (
    <div
      data-testid={`source-${source.name}`}
      className="bg-shelvarr-surface border border-shelvarr-border rounded-lg overflow-hidden"
    >
      <div className="p-4 flex items-center justify-between">
        <div className="flex items-center gap-4">
          <button
            onClick={handleToggle}
            disabled={loading}
            className={`relative w-12 h-6 rounded-full transition-colors ${
              isEnabled ? 'bg-blue-600' : 'bg-shelvarr-bg'
            }`}
          >
            <span
              className={`absolute top-1 w-4 h-4 rounded-full bg-white transition-transform ${
                isEnabled ? 'left-7' : 'left-1'
              }`}
            />
          </button>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-medium text-white">{source.displayName}</h3>
              {status && (
                <SourceStatusBadge status={status.status} showLabel />
              )}
            </div>
            <p className="text-sm text-shelvarr-text-muted">{source.description}</p>
            {parserHealth?.suspect && (
              <p className="flex items-center gap-1 text-xs text-amber-400 mt-1">
                <WarningIcon />
                Parser may be broken — {parserHealth.consecutiveFailures} searches in a row
                didn&apos;t match this source&apos;s expected page structure.
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {hasAuthFields && hasCredentials && (
            <span className="text-xs text-green-400 bg-green-400/20 px-2 py-1 rounded">
              {source.requiresAuth ? 'Authenticated' : 'Configured'}
            </span>
          )}
          {hasProxy && (
            <span className="text-xs text-blue-300 bg-blue-400/20 px-2 py-1 rounded">Proxied</span>
          )}
          <button
            onClick={handleTest}
            disabled={testing}
            className="text-sm text-shelvarr-text-muted hover:text-white transition-colors"
          >
            {testing ? 'Testing...' : 'Test'}
          </button>
          <button
            onClick={() => setExpanded(!expanded)}
            aria-label={expanded ? `Hide ${source.displayName} settings` : `Show ${source.displayName} settings`}
            className="text-shelvarr-text-muted hover:text-white transition-colors"
          >
            <ChevronIcon expanded={expanded} />
          </button>
        </div>
      </div>

      {testResult && (
        <div
          className={`px-4 py-2 text-sm ${
            testResult.success
              ? 'bg-green-400/10 text-green-400'
              : 'bg-red-400/10 text-red-400'
          }`}
        >
          {testResult.message}
        </div>
      )}

      {expanded && hasAuthFields && (
        <div className="p-4 border-t border-shelvarr-border bg-shelvarr-bg/50">
          {hasCredentials ? (
            <div className="flex items-center justify-between">
              <span className="text-sm text-shelvarr-text-muted">
                {source.requiresAuth
                  ? 'Credentials saved. Downloads will use your account.'
                  : 'API key saved. Downloads will use the member download path.'}
              </span>
              <button
                onClick={handleClearCredentials}
                disabled={loading}
                className="text-sm text-red-400 hover:text-red-300 transition-colors"
              >
                Clear {source.requiresAuth ? 'Credentials' : 'API Key'}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-shelvarr-text-muted">
                {source.requiresAuth
                  ? `Enter your ${source.displayName} credentials to enable downloads:`
                  : `Enter your ${source.displayName} member API key for faster, reliable downloads:`}
              </p>
              {source.authFields?.map((field) => (
                <input
                  key={field.name}
                  type={field.type}
                  placeholder={field.label}
                  value={fieldValues[field.name] ?? ''}
                  onChange={(e) =>
                    setFieldValues((prev) => ({ ...prev, [field.name]: e.target.value }))
                  }
                  className="w-full bg-shelvarr-bg border border-shelvarr-border rounded-lg px-3 py-2 text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500"
                />
              ))}
              <button
                onClick={handleSaveCredentials}
                disabled={loading || !fieldsFilled}
                className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
              >
                {loading ? 'Saving...' : source.requiresAuth ? 'Save Credentials' : 'Save API Key'}
              </button>
            </div>
          )}
        </div>
      )}

      {expanded && supportsMirrors && (
        <MirrorList source={source} mirrors={mirrors} statuses={statuses} />
      )}
      {expanded && <NetworkSettings source={source} config={config} />}
    </div>
  );
}

/**
 * Mirror domains for one shadow library (E1-1).
 *
 * These used to be constants in the download services, so following a domain
 * rotation meant a new release. Anything changed here takes effect on the
 * next search or download — there is nothing to restart.
 */
function MirrorList({
  source,
  mirrors,
  statuses,
}: {
  source: SourceInfo;
  mirrors: SourceMirror[];
  statuses: SourceStatus[];
}) {
  const router = useRouter();
  const toast = useToast();
  const [newDomain, setNewDomain] = useState('');
  const [busy, setBusy] = useState(false);
  const [localMirrors, setLocalMirrors] = useState(mirrors);

  // Sync when server data arrives after a refresh.
  useEffect(() => { setLocalMirrors(mirrors); }, [mirrors]);

  const run = async (action: () => Promise<{ success: boolean; error?: string }>) => {
    setBusy(true);
    const result = await action();
    if (!result.success) toast.error(result.error || 'Failed to update mirrors');
    router.refresh();
    setBusy(false);
    return result.success;
  };

  const handleMove = async (index: number, direction: 'up' | 'down') => {
    const next = [...localMirrors];
    const swap = direction === 'up' ? index - 1 : index + 1;
    [next[index], next[swap]] = [next[swap]!, next[index]!];
    setLocalMirrors(next);
    await run(() => reorderDownloadSourceMirror(localMirrors[index]!.id, direction));
  };

  const handleAdd = async () => {
    if (!newDomain.trim()) return;
    const added = await run(() => addDownloadSourceMirror(source.name, newDomain));
    if (added) {
      setNewDomain('');
      toast.success('Mirror added — it will be used from the next search');
    }
  };

  const statusFor = (domain: string) =>
    statuses.find((s) => s.name === mirrorStatusKey(source.name, domain))?.status;

  return (
    <div
      data-testid={`mirrors-${source.name}`}
      className="p-4 border-t border-shelvarr-border bg-shelvarr-bg/50 space-y-3"
    >
      <div>
        <h4 className="text-sm font-medium text-white">Mirror domains</h4>
        <p className="text-xs text-shelvarr-text-muted mt-0.5">
          Tried in this order, best-performing first. When {source.displayName} moves to a new
          domain, add it here — no restart, no new version.
        </p>
      </div>

      {localMirrors.length === 0 ? (
        <p className="text-sm text-amber-400">
          No mirrors configured. {source.displayName} can&apos;t be searched until you add one.
        </p>
      ) : (
        <ul className="space-y-1">
          {localMirrors.map((mirror, index) => {
            const status = statusFor(mirror.domain);
            return (
              <li
                key={mirror.id}
                data-testid={`mirror-${mirror.domain}`}
                className="flex items-center gap-3 bg-shelvarr-surface border border-shelvarr-border rounded-lg px-3 py-2"
              >
                <input
                  type="checkbox"
                  checked={mirror.enabled === 1}
                  disabled={busy}
                  aria-label={`Use ${mirror.domain}`}
                  onChange={(e) =>
                    run(() => toggleDownloadSourceMirror(mirror.id, e.target.checked))
                  }
                  className="accent-blue-600"
                />
                <span
                  className={`text-sm font-mono ${
                    mirror.enabled === 1 ? 'text-white' : 'text-shelvarr-text-muted line-through'
                  }`}
                >
                  {mirror.domain}
                </span>
                {status && <SourceStatusBadge status={status} />}
                {mirror.added_by === 'user' && (
                  <span className="text-xs text-shelvarr-text-muted">added by you</span>
                )}
                <span className="ml-auto flex items-center gap-1">
                  <button
                    onClick={() => handleMove(index, 'up')}
                    disabled={busy || index === 0}
                    aria-label={`Move ${mirror.domain} up`}
                    className="text-shelvarr-text-muted hover:text-white transition-colors disabled:opacity-30"
                  >
                    ↑
                  </button>
                  <button
                    onClick={() => handleMove(index, 'down')}
                    disabled={busy || index === localMirrors.length - 1}
                    aria-label={`Move ${mirror.domain} down`}
                    className="text-shelvarr-text-muted hover:text-white transition-colors disabled:opacity-30"
                  >
                    ↓
                  </button>
                  <button
                    onClick={() => run(() => removeDownloadSourceMirror(mirror.id))}
                    disabled={busy}
                    aria-label={`Remove ${mirror.domain}`}
                    className="text-sm text-red-400 hover:text-red-300 transition-colors disabled:opacity-50 ml-2"
                  >
                    Remove
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex items-center gap-2">
        <input
          type="text"
          value={newDomain}
          disabled={busy}
          placeholder={`New ${source.displayName} domain`}
          aria-label={`New ${source.displayName} mirror domain`}
          onChange={(e) => setNewDomain(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') handleAdd();
          }}
          className="flex-1 bg-shelvarr-bg border border-shelvarr-border rounded-lg px-3 py-2 text-sm text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500"
        />
        <button
          onClick={handleAdd}
          disabled={busy || !newDomain.trim()}
          className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          Add mirror
        </button>
      </div>
    </div>
  );
}

/**
 * Per-source proxy and User-Agent (E1-7).
 *
 * Both are per-source rather than global on purpose: an operator's ISP
 * typically blocks one or two of these domains, not all of them, and routing
 * everything through a proxy when only Anna's Archive needs it is slower and
 * more conspicuous than it needs to be.
 */
function NetworkSettings({
  source,
  config,
}: {
  source: SourceInfo;
  config?: DownloadSourceConfig;
}) {
  const router = useRouter();
  const toast = useToast();
  const [proxyUrl, setProxyUrl] = useState(config?.proxy_url ?? '');
  const [userAgent, setUserAgent] = useState(config?.user_agent ?? '');
  const [saving, setSaving] = useState(false);

  // A refresh brings new props; take them as the new truth unless the field
  // is mid-edit, which is what the saving flag stands in for.
  useEffect(() => {
    if (saving) return;
    setProxyUrl(config?.proxy_url ?? '');
    setUserAgent(config?.user_agent ?? '');
  }, [config?.proxy_url, config?.user_agent, saving]);

  const handleSave = async () => {
    setSaving(true);
    const result = await saveDownloadSourceNetwork(source.name, { proxyUrl, userAgent });
    if (result.success) toast.success('Network settings saved');
    else toast.error(result.error || 'Failed to save network settings');
    router.refresh();
    setSaving(false);
  };

  return (
    <div className="p-4 border-t border-shelvarr-border bg-shelvarr-bg/50 space-y-3">
      <div>
        <h4 className="text-sm font-medium text-white">Network</h4>
        <p className="text-sm text-shelvarr-text-muted mt-0.5">
          Applies to {source.displayName} requests only. Leave blank to connect directly.
        </p>
      </div>

      <label className="block space-y-1">
        <span className="text-xs text-shelvarr-text-muted">Proxy URL</span>
        <input
          type="text"
          value={proxyUrl}
          onChange={(e) => setProxyUrl(e.target.value)}
          placeholder="socks5://127.0.0.1:1080"
          spellCheck={false}
          className="w-full bg-shelvarr-bg border border-shelvarr-border rounded-lg px-3 py-2 text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500"
        />
        <span className="block text-xs text-shelvarr-text-muted">
          http, https, socks4, socks5 or socks5h. Credentials go in the URL:
          <code className="ml-1">socks5://user:pass@host:1080</code>
        </span>
      </label>

      <label className="block space-y-1">
        <span className="text-xs text-shelvarr-text-muted">User-Agent</span>
        <input
          type="text"
          value={userAgent}
          onChange={(e) => setUserAgent(e.target.value)}
          placeholder="Default browser User-Agent"
          spellCheck={false}
          className="w-full bg-shelvarr-bg border border-shelvarr-border rounded-lg px-3 py-2 text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-blue-500"
        />
      </label>

      <button
        onClick={handleSave}
        disabled={saving}
        className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
      >
        {saving ? 'Saving...' : 'Save Network Settings'}
      </button>
    </div>
  );
}

function WarningIcon() {
  return (
    <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z"
      />
    </svg>
  );
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={`w-5 h-5 transition-transform ${expanded ? 'rotate-180' : ''}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
    >
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
    </svg>
  );
}

function FlareSolverrCard({ initialConfig }: { initialConfig: FlareSolverrConfig }) {
  const router = useRouter();
  const toast = useToast();
  const [url, setUrl] = useState(initialConfig.url);
  const [enabled, setEnabled] = useState(initialConfig.enabled);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; message: string } | null>(null);

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    const result = await testFlareSolverr(url.trim());
    setTestResult({
      success: result.success,
      message: result.success
        ? `Connected${result.version ? ` · v${result.version}` : ''}`
        : (result.error ?? 'Unreachable'),
    });
    setTesting(false);
  };

  const handleSave = async () => {
    setSaving(true);
    const result = await saveFlareSolverrSettings({ url: url.trim(), enabled });
    setSaving(false);
    if (result.success) {
      toast.success('FlareSolverr settings saved');
      router.refresh();
    } else {
      toast.error(result.error ?? 'Failed to save');
    }
  };

  return (
    <div className="bg-shelvarr-surface border border-shelvarr-border rounded-lg p-4 space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="font-medium text-white text-sm">FlareSolverr</div>
          <div className="text-xs text-shelvarr-text-muted mt-0.5">
            Runs a headless Chrome to solve Cloudflare challenges. Must be running on this machine or accessible via network.
          </div>
        </div>
        <label className="flex items-center gap-2 cursor-pointer shrink-0">
          <span className="text-xs text-shelvarr-text-muted">Enabled</span>
          <div
            onClick={() => setEnabled((v) => !v)}
            className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${enabled ? 'bg-shelvarr-primary' : 'bg-shelvarr-border'}`}
          >
            <span
              className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${enabled ? 'translate-x-4.5' : 'translate-x-0.5'}`}
            />
          </div>
        </label>
      </div>

      <div className="space-y-1">
        <label className="text-xs font-medium text-shelvarr-text-muted">URL</label>
        <input
          type="text"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="http://localhost:8191"
          className="w-full bg-shelvarr-bg border border-shelvarr-border rounded px-3 py-1.5 text-sm text-white placeholder-shelvarr-text-muted focus:outline-none focus:border-shelvarr-primary"
        />
      </div>

      <div className="flex items-center gap-3">
        <button
          onClick={handleSave}
          disabled={saving}
          className="bg-shelvarr-primary hover:bg-shelvarr-primary-hover text-white px-4 py-1.5 rounded text-sm font-medium transition-colors disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          onClick={handleTest}
          disabled={testing || !url.trim()}
          className="bg-shelvarr-surface border border-shelvarr-border hover:border-shelvarr-primary text-shelvarr-text-muted hover:text-white px-4 py-1.5 rounded text-sm font-medium transition-colors disabled:opacity-50"
        >
          {testing ? 'Testing…' : 'Test'}
        </button>
        {testResult && (
          <span className={`text-xs ${testResult.success ? 'text-green-400' : 'text-red-400'}`}>
            {testResult.message}
          </span>
        )}
      </div>
    </div>
  );
}
