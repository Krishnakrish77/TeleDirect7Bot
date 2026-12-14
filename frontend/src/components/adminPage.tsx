import { type ReactNode, FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { aiSuggestItem, applyAdminBookMetadata, clearAdminItemTmdb, deleteAdminSubtitle, fetchAdminItem, fetchAdminSeriesList, fetchAdminStatus, fetchAiModels, fetchAdminSubtitle, fetchTmdbPreview, mergeAdminSeries, resolveTmdbImdb, runAdminAction, runAdminMaintenance, saveAdminItem, searchAdminBooks, searchAdminSubtitles, uploadAdminSubtitle } from '../api';
import { FilmIcon, FilterIcon, MusicIcon, PlayIcon, SearchIcon, ShieldIcon, TrashIcon, XIcon } from '../icons';
import { Checkbox } from './ui/checkbox';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Progress } from './ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { Dialog, DialogClose, DialogContent, DialogTitle } from './ui/dialog';
import { Tabs, TabsList, TabsTrigger } from './ui/tabs';

export function AdminNav({
  routeKind,
  locationSearch,
}: {
  routeKind: string;
  locationSearch: string;
}) {
  const tab = new URLSearchParams(locationSearch).get('tab');
  const is = (kind: string, t?: string) =>
    routeKind === kind && (t === undefined ? !tab : tab === t);
  return (
    <nav className="admin-nav" role="tablist" aria-label="Admin sections">
      <a role="tab" aria-selected={is('admin')} className={is('admin') ? 'active' : ''} href="/admin">Catalogue</a>
      <a role="tab" aria-selected={is('admin', 'ops')} className={is('admin', 'ops') ? 'active' : ''} href="/admin?tab=ops">Operations</a>
      <a role="tab" aria-selected={routeKind === 'admin-dashboard'} className={routeKind === 'admin-dashboard' ? 'active' : ''} href="/admin/dashboard">Dashboard</a>
      <a role="tab" aria-selected={routeKind === 'admin-trending'} className={routeKind === 'admin-trending' ? 'active' : ''} href="/admin/trending">Trending</a>
      <a role="tab" aria-selected={routeKind === 'admin-requests'} className={routeKind === 'admin-requests' ? 'active' : ''} href="/admin/requests">Requests</a>
      <a role="tab" aria-selected={routeKind === 'admin-iptv'} className={routeKind === 'admin-iptv' ? 'active' : ''} href="/admin/iptv">IPTV</a>
    </nav>
  );
}

export function AdminFrame({
  routeKind,
  locationSearch,
  children,
}: {
  routeKind: string;
  locationSearch: string;
  children: ReactNode;
}) {
  return (
    <div className="admin-frame">
      <aside className="admin-sidebar" aria-label="Admin navigation">
        <a className="admin-sidebar-brand" href="/admin">
          <ShieldIcon />
          <span>
            <strong>TeleDirect</strong>
            <small>Admin workspace</small>
          </span>
        </a>
        <AdminNav routeKind={routeKind} locationSearch={locationSearch} />
        <p className="admin-sidebar-hint">Changes affect the shared catalogue. Review destructive actions before running them.</p>
      </aside>
      <div className="admin-frame-content">{children}</div>
    </div>
  );
}
import type { AdminItem, AdminItemEditPayload, AdminProgressState, AdminResponse, AdminSeriesOption, AdminStatusResponse, AiSuggestResponse, BookMetadataCandidate, SubtitleSearchResult, TmdbPreviewResult, User } from '../types';
import { ErrorPanel, LoadingRows } from './common';
import { tmdbImageUrl } from '../utils/tmdb';

const AI_MODELS_TTL = 5 * 60 * 1000;
let _cachedAiModels: { models: Array<{ id: string; name: string }>; ts: number } | null = null;

function getCachedAiModels(): Array<{ id: string; name: string }> | null {
  if (_cachedAiModels && Date.now() - _cachedAiModels.ts < AI_MODELS_TTL) return _cachedAiModels.models;
  return null;
}

type Navigate = (href: string, replace?: boolean) => void;

const QUALITY_OPTIONS = ['480p', '720p', '1080p', '4K'];
const SOURCE_TYPE_OPTIONS = ['PreDVD', 'DVDScr', 'HDTS', 'TS', 'TC', 'CAM'];

function formatBytes(bytes: number): string {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? Math.round(value) : value.toFixed(1)} ${units[index]}`;
}

function adminUrl(params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `/admin?${qs}` : '/admin';
}

function statusRunning(status: AdminStatusResponse | null | undefined): boolean {
  if (!status) return false;
  return Boolean(
    status.seed?.running ||
    status.enrich?.running ||
    status.credits?.running ||
    status.reindex?.running ||
    status.probe?.running ||
    status.episode_fill?.running ||
    status.migrate?.running ||
    status.prune_non_admin?.running ||
    Object.values(status.maintenance || {}).some((job) => job?.running),
  );
}

function progressPct(state: { total?: number; done?: number; scanned?: number } | undefined): number {
  if (!state?.total) return 0;
  const done = state.done ?? state.scanned ?? 0;
  return Math.max(0, Math.min(100, Math.round((done / state.total) * 100)));
}

type AdminJobKey = 'seed' | 'reconciliation' | 'enrich' | 'credits' | 'reindex' | 'probe' | 'intro_detect' | 'episode_fill' | 'migrate' | 'prune_non_admin';

type AdminJobDefinition = {
  key: AdminJobKey;
  label: string;
  description: string;
  action?: string;
  actionLabel?: string;
  confirmMessage?: string;
  detail: (state: AdminProgressState) => string;
};

const ADMIN_JOBS: AdminJobDefinition[] = [
  {
    key: 'seed',
    label: 'Catalogue seed',
    description: 'Scans BIN history and loads the in-app catalogue.',
    detail: (state) => state.running ? `${state.scanned ?? 0}/${state.total ?? 0} scanned` : 'Automatic on startup',
  },
  {
    key: 'reconciliation',
    label: 'Deletion safety audit',
    description: 'Checks a small BIN slice for deletions missed while offline.',
    detail: (state) => {
      const interval = Number(state.interval_seconds || 0);
      const every = interval >= 3600 ? `${Math.round(interval / 3600)}h` : interval ? `${Math.round(interval / 60)}m` : 'the configured interval';
      if (state.running) return `Checking ${state.checked ?? 0} entries`;
      if (state.checked) return `Last batch: ${state.checked} checked, ${state.removed ?? 0} removed · every ${every}`;
      return `Automatic · every ${every}`;
    },
  },
  {
    key: 'enrich',
    label: 'TMDB enrichment',
    description: 'Matches movies and series against metadata providers.',
    action: 'enrich',
    actionLabel: 'Run enrichment',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} checked - ${state.enriched ?? 0} matched` : 'Ready to fill missing metadata',
  },
  {
    key: 'credits',
    label: 'TMDB detail backfill',
    description: 'Fills missing credits, ratings, runtime, certification, and topics from existing TMDB IDs.',
    action: 'backfill-credits',
    actionLabel: 'Backfill TMDB details',
    confirmMessage: 'Backfill missing TMDB detail fields from existing TMDB IDs?',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} checked - ${state.updated ?? 0} updated` : 'Safe backfill for TMDB gaps',
  },
  {
    key: 'reindex',
    label: 'Re-index catalogue',
    description: 'Rebuilds grouping, quality buckets, and search metadata.',
    action: 'reindex',
    actionLabel: 'Run Re-index',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} processed` : 'Ready to rebuild catalogue indexes',
  },
  {
    key: 'probe',
    label: 'Codec probe',
    description: 'Checks browser playback compatibility for unprobed videos.',
    action: 'probe-codecs',
    actionLabel: 'Run codec probe',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} probed - ${state.found_incompatible ?? 0} flagged` : 'Ready to inspect playback health',
  },
  {
    key: 'intro_detect',
    label: 'Intro detection',
    description: 'Fingerprints episode audio to find recurring theme songs and enable the Skip intro button. Skips episodes you set by hand.',
    action: 'detect-intros',
    actionLabel: 'Detect intros',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} episodes - ${state.intros_found ?? 0} intros found` : 'Detects theme songs across series episodes',
  },
  {
    key: 'episode_fill',
    label: 'Episode metadata',
    description: 'Fetches missing season and episode details for series.',
    action: 'fetch-episodes',
    actionLabel: 'Run episode fetch',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} checked - ${state.filled ?? 0} filled` : 'Ready to fill series gaps',
  },
  {
    key: 'migrate',
    label: 'Mongo migration',
    description: 'Copies catalogue state to MongoDB storage when configured.',
    action: 'migrate-to-mongo',
    actionLabel: 'Run Mongo migration',
    confirmMessage: 'Run Mongo migration?',
    detail: (state) => state.running || state.phase ? `${state.phase || 'running'} - ${state.done ?? 0}/${state.total ?? 0}` : 'Requires Mongo configuration',
  },
  {
    key: 'prune_non_admin',
    label: 'Non-admin prune',
    description: 'Removes known non-admin uploads from the public catalogue; private stream files stay in BIN.',
    action: 'prune-non-admin',
    actionLabel: 'Run non-admin prune',
    confirmMessage: 'Remove known non-admin uploads from the catalogue? This keeps their private stream files in BIN.',
    detail: (state) => state.running ? `${state.done ?? 0}/${state.total ?? 0} scanned - ${state.removed ?? 0} removed` : state.removed ? `Last run removed ${state.removed}` : 'Ready to tidy the catalogue',
  },
];

function jobStateLabel(state: AdminProgressState): string {
  if (state.error || state.last_error || state.phase === 'failed') return 'Failed';
  if (state.running) return 'Running';
  if (state.total && progressPct(state) >= 100) return 'Complete';
  return 'Idle';
}

function jobStateClass(state: AdminProgressState): string {
  if (state.error || state.last_error || state.phase === 'failed') return 'failed';
  if (state.running) return 'running';
  if (state.total && progressPct(state) >= 100) return 'complete';
  return 'idle';
}

function activeJobCount(status: AdminStatusResponse): number {
  return ADMIN_JOBS.filter((job) => status[job.key]?.running).length;
}

function itemSubtitle(item: AdminItem): string {
  if (item.mediaKind === 'audio') {
    return [item.artist, item.albumTitle].filter(Boolean).join(' - ') || 'Music';
  }
  if (item.seriesTitle) {
    const episode = item.season !== null && item.episode !== null
      ? `S${String(item.season).padStart(2, '0')}E${String(item.episode).padStart(2, '0')}`
      : '';
    return [item.seriesTitle, episode].filter(Boolean).join(' - ');
  }
  return item.fileName || 'Standalone';
}

function selectedIds(selected: Set<number>): number[] {
  return Array.from(selected.values());
}

function resolveSeriesKey(value: string, series: AdminSeriesOption[]): string {
  const input = value.trim();
  if (!input) return '';
  const match = series.find((item) => (
    item.key === input ||
    item.title.toLowerCase() === input.toLowerCase()
  ));
  return match?.key || input;
}

export function AdminGate({
  user,
  onSignIn,
}: {
  user: User | null;
  onSignIn: () => void;
}) {
  return (
    <main className="admin-main">
      <div className="empty-state">
        <ShieldIcon />
        <strong>{user ? 'Admin access required' : 'Sign in to manage TeleDirect'}</strong>
        {user ? (
          <a className="secondary-action" href="/">Back to library</a>
        ) : (
          <Button type="button" onClick={onSignIn}>Sign in</Button>
        )}
      </div>
    </main>
  );
}

function AdminHero({ data }: { data: AdminResponse }) {
  const issueCount = data.stats.missing_poster + data.stats.missing_thumb + data.stats.duplicate_extras;
  return (
    <section className="admin-hero">
      <div className="admin-hero-top">
        <div className="admin-hero-copy">
          <h1>Admin console</h1>
          <p>
            {data.catalogueSize.toLocaleString()} items total.
            {' '}
            {data.filteredCount.toLocaleString()} match the current view.
          </p>
        </div>
      </div>
      <div className="admin-metrics" aria-label="Catalogue health">
        <span>
          <FilmIcon />
          <small>Movies</small>
          <strong>{data.stats.kinds.movies.toLocaleString()}</strong>
          <em>{data.stats.missing_poster.toLocaleString()} missing posters</em>
        </span>
        <span>
          <PlayIcon />
          <small>Episodes</small>
          <strong>{data.stats.kinds.series_episodes.toLocaleString()}</strong>
          <em>{data.stats.missing_thumb.toLocaleString()} missing thumbs</em>
        </span>
        <span>
          <MusicIcon />
          <small>Tracks</small>
          <strong>{data.stats.audio_count.toLocaleString()}</strong>
          <em>{data.stats.album_count.toLocaleString()} albums</em>
        </span>
        <span className={issueCount ? 'warn' : ''}>
          <FilterIcon />
          <small>Cleanup</small>
          <strong>{issueCount.toLocaleString()}</strong>
          <em>{issueCount ? 'needs review' : 'no open issues'}</em>
        </span>
      </div>
    </section>
  );
}

function AdminControls({
  data,
  query,
  setQuery,
  onSubmit,
  updateParam,
}: {
  data: AdminResponse;
  query: string;
  setQuery: (next: string) => void;
  onSubmit: (event: FormEvent) => void;
  updateParam: (patch: Record<string, string | number | null>) => void;
}) {
  return (
    <section className="admin-controls">
      <form className="admin-search" role="search" onSubmit={onSubmit}>
        <SearchIcon />
        <Input
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder="Search title, file, tag, artist, bin id"
          autoComplete="off"
        />
        <Button type="submit" size="sm">Search</Button>
      </form>

      <div className="admin-select-row">
        <label>
          <span>Filter</span>
          <Select value={data.filterName} onValueChange={(filter) => updateParam({ filter, page: 1 })}>
            <SelectTrigger aria-label="Filter"><SelectValue /></SelectTrigger>
            <SelectContent>
              {data.filters.map((filter) => <SelectItem key={filter.value} value={filter.value}>{filter.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        <label>
          <span>Sort</span>
          <Select value={data.sortCol} onValueChange={(sort) => updateParam({ sort, page: 1 })}>
            <SelectTrigger aria-label="Sort"><SelectValue /></SelectTrigger>
            <SelectContent>
              {data.sortOptions.map((sort) => <SelectItem key={sort.value} value={sort.value}>{sort.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        <label>
          <span>Direction</span>
          <Select value={data.sortDir} onValueChange={(dir) => updateParam({ dir, page: 1 })}>
            <SelectTrigger aria-label="Direction"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="desc">Desc</SelectItem>
              <SelectItem value="asc">Asc</SelectItem>
            </SelectContent>
          </Select>
        </label>
      </div>
    </section>
  );
}

function AdminJobCenter({
  status,
  busy,
  onRun,
}: {
  status: AdminStatusResponse;
  busy: string;
  onRun: (action: string, confirmMessage?: string) => void;
}) {
  const runningCount = activeJobCount(status);

  return (
    <section className="admin-panel admin-job-center">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Live work</p>
          <h2>Job center</h2>
        </div>
        <span>{runningCount ? `${runningCount} running` : `${status.catalogue_size.toLocaleString()} indexed`}</span>
      </div>
      <div className="admin-job-grid">
        {ADMIN_JOBS.map((job) => {
          const state = status[job.key] || {};
          const pct = progressPct(state);
          const stateClass = jobStateClass(state);
          const running = Boolean(state.running);
          const disabled = Boolean(busy) || running || Boolean(job.action && statusRunning(status)) || !job.action;
          return (
            <article key={job.key} className={`admin-job-card ${stateClass}`}>
              <div className="admin-job-card-head">
                <div>
                  <strong>{job.label}</strong>
                  <small>{job.description}</small>
                </div>
                <span>{jobStateLabel(state)}</span>
              </div>
              <div className="admin-job-progress" aria-label={`${job.label} progress`}>
                <Progress value={running && pct === 0 ? 12 : pct} />
                <em>{pct ? `${pct}%` : running ? 'Starting' : 'No active run'}</em>
              </div>
              <p>{state.error || state.last_error || state.last_title || job.detail(state)}</p>
              {job.action ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={disabled}
                  onClick={() => onRun(job.action!, job.confirmMessage)}
                >
                  {busy === job.action ? 'Queueing...' : job.actionLabel || 'Run'}
                </Button>
              ) : (
                <Button type="button" variant="outline" size="sm" disabled>Automatic</Button>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function MaintenancePanel({
  busy,
  status,
  onRun,
  onMergeSeries,
}: {
  busy: string;
  status: AdminStatusResponse;
  onRun: (action: string, confirmMessage?: string) => void;
  onMergeSeries: (sourceKey: string, targetKey: string) => Promise<void>;
}) {
  const actions = [
    ['backfill-credits', 'Backfill TMDB details', 'Fill missing credits, ratings, runtime, certification, and topics from existing TMDB IDs', 'Backfill missing TMDB detail fields from existing TMDB IDs?'],
    ['metadata-cleanup', 'Backfill metadata', 'Force-refresh TMDB credits and episode details', 'Run metadata backfill? This refreshes TMDB-owned fields for video items.'],
    ['clear-audio-tmdb', 'Fix audio', 'Clear bad TMDB matches'],
    ['clear-audio-thumbs', 'Audio thumbs', 'Refresh music artwork'],
    ['reprobe-audio-genres', 'Audio genres', 'Backfill missing ID3 genre facets'],
    ['clear-all-thumbs', 'All thumbs', 'Refresh every thumbnail'],
    ['dedupe', 'De-dupe', 'Delete duplicate uploads'],
    ['prune-non-admin', 'Prune non-admin', 'Remove known non-admin uploads from the public catalogue', 'Remove known non-admin uploads from the catalogue? This keeps their private stream files in BIN.'],
    ['prune-stale', 'Prune stale', 'Remove missing BIN rows'],
    ['rescan-bin', 'Rescan BIN', 'Re-scan the deep BIN history window and re-index anything missing', 'Rescan the full BIN history window? This re-reads up to 800 recent messages and re-indexes anything the catalogue is missing.'],
    ['migrate-to-mongo', 'Mongo', 'Start migration'],
  ] as const;

  return (
    <section className="admin-panel admin-maintenance-panel">
      <div className="section-heading">
        <div>
          <p className="eyebrow">Quick operations</p>
          <h2>Cleanup tools</h2>
        </div>
      </div>
      <div className="maintenance-grid">
        {actions.map(([action, label, description, confirmMessage]) => {
          const dangerous = action === 'dedupe' || action === 'prune-non-admin' || action === 'prune-stale' || action === 'clear-all-thumbs' || action === 'migrate-to-mongo';
          const job = status.maintenance?.[action];
          const jobRunning = Boolean(job?.running);
          const jobDetail = (() => {
            if (jobRunning) return 'Working — this panel updates when it finishes';
            if (job?.result) {
              const finished = job.finished_at ? new Date(job.finished_at * 1000) : undefined;
              const when = finished && !Number.isNaN(finished.getTime())
                ? finished.toLocaleTimeString()
                : '';
              return when ? `${job.result} (${when})` : job.result;
            }
            return description;
          })();
          return (
            <button
              key={action}
              type="button"
              className={dangerous ? 'danger-zone' : ''}
              disabled={Boolean(busy) || jobRunning}
              onClick={() => onRun(action, confirmMessage || (dangerous ? `Run ${label}?` : undefined))}
            >
              <strong>{jobRunning ? 'Queued...' : busy === action ? 'Running...' : label}</strong>
              <span>{jobDetail}</span>
            </button>
          );
        })}
      </div>
      <MergeSeriesTool busy={busy} onMergeSeries={onMergeSeries} />
    </section>
  );
}

function MergeSeriesTool({
  busy,
  onMergeSeries,
}: {
  busy: string;
  onMergeSeries: (sourceKey: string, targetKey: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [series, setSeries] = useState<AdminSeriesOption[]>([]);
  const [source, setSource] = useState('');
  const [target, setTarget] = useState('');
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || loaded) return undefined;
    const controller = new AbortController();
    setLoading(true);
    fetchAdminSeriesList(controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setSeries(items);
          setLoaded(true);
        }
      })
      .catch((err: Error) => {
        if (!controller.signal.aborted) {
          setError(err.message || 'Unable to load series');
          setLoaded(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loaded, open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const sourceKey = resolveSeriesKey(source, series);
    const targetKey = resolveSeriesKey(target, series);
    setError('');
    if (!sourceKey || !targetKey) {
      setError('Choose both source and target series.');
      return;
    }
    if (sourceKey === targetKey) {
      setError('Source and target must be different.');
      return;
    }
    if (!window.confirm(`Merge "${source}" into "${target}"?`)) return;
    try {
      await onMergeSeries(sourceKey, targetKey);
      setSource('');
      setTarget('');
      setSeries([]);
      setLoaded(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Merge failed');
    }
  };

  return (
    <div className="admin-merge-tool">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
      >
        Merge series
      </Button>
      {open && (
        <form className="admin-merge-form" onSubmit={submit}>
          <datalist id="admin-merge-series-list">
            {series.map((item) => (
              <option key={item.key} value={item.key} label={`${item.title} · ${item.count} episodes`} />
            ))}
          </datalist>
          <label>
            <span>Source</span>
            <Input
              value={source}
              onChange={(event) => setSource(event.currentTarget.value)}
              list="admin-merge-series-list"
              placeholder={loading ? 'Loading series...' : 'source series key'}
            />
          </label>
          <label>
            <span>Target</span>
            <Input
              value={target}
              onChange={(event) => setTarget(event.currentTarget.value)}
              list="admin-merge-series-list"
              placeholder="target series key"
            />
          </label>
          <Button type="submit" size="sm" disabled={Boolean(busy) || loading}>
            {busy === 'merge-series' ? 'Merging...' : 'Merge'}
          </Button>
          {error && <p className="admin-merge-error">{error}</p>}
        </form>
      )}
    </div>
  );
}

function BulkBar({
  selected,
  data,
  busy,
  setSelected,
  onAction,
}: {
  selected: Set<number>;
  data: AdminResponse;
  busy: string;
  setSelected: (next: Set<number>) => void;
  onAction: (action: string, payload?: Record<string, unknown>, confirmMessage?: string) => void;
}) {
  const [tags, setTags] = useState('');
  const [quality, setQuality] = useState('1080p');
  const [sourceType, setSourceType] = useState('PreDVD');
  const [seriesTitle, setSeriesTitle] = useState('');
  const [season, setSeason] = useState('1');
  const [tmdbId, setTmdbId] = useState('');
  const [tmdbKind, setTmdbKind] = useState<'tv' | 'movie'>('tv');
  const count = selected.size;

  if (!count) return null;

  return (
    <section className="admin-bulk">
      <div className="admin-bulk-head">
        <strong>{count} selected</strong>
        <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set())}>Clear</Button>
      </div>
      <div className="admin-bulk-actions">
        <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('hide')}>Hide</Button>
        <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('unhide')}>Unhide</Button>
        <Button type="button" size="sm" disabled={Boolean(busy)} onClick={() => onAction('enrich')}>Enrich</Button>
        <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('probe')}>Probe</Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={Boolean(busy)}
          onClick={() => onAction('delete', {}, `Delete ${count} entries?`)}
        >
          Delete
        </Button>
      </div>
      <div className="admin-bulk-fields">
        <label>
          <span>Tags</span>
          <Input value={tags} onChange={(event) => setTags(event.currentTarget.value)} placeholder="space separated" />
          <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('retag', { tags })}>Set</Button>
        </label>
        <label>
          <span>Quality</span>
          <Select value={quality} onValueChange={setQuality}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>{QUALITY_OPTIONS.map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}</SelectContent>
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('quality', { quality })}>Apply</Button>
        </label>
        <label>
          <span>Print</span>
          <Select value={sourceType} onValueChange={setSourceType}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="">Clean</SelectItem>
              {SOURCE_TYPE_OPTIONS.map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('source', { sourceType })}>Apply</Button>
        </label>
        <label>
          <span>Series</span>
          <Input
            value={seriesTitle}
            onChange={(event) => setSeriesTitle(event.currentTarget.value)}
            list="admin-known-series"
            placeholder="series title"
          />
          <Input
            className="short"
            value={season}
            onChange={(event) => setSeason(event.currentTarget.value)}
            inputMode="numeric"
            placeholder="S"
          />
          <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('series', { seriesTitle, season })}>Set</Button>
        </label>
        <label>
          <span>TMDB</span>
          <Input value={tmdbId} onChange={(event) => setTmdbId(event.currentTarget.value)} inputMode="numeric" placeholder="id" />
          <Select value={tmdbKind} onValueChange={(value) => setTmdbKind(value as 'tv' | 'movie')}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="tv">TV</SelectItem>
              <SelectItem value="movie">Movie</SelectItem>
            </SelectContent>
          </Select>
          <Button type="button" variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => onAction('tmdb-id', { tmdbId, tmdbKind })}>Apply</Button>
        </label>
      </div>
      <datalist id="admin-known-series">
        {data.knownSeries.map((series) => <option key={series} value={series} />)}
      </datalist>
    </section>
  );
}

function DuplicateResolutionBanner({
  data,
  busy,
  onDedupe,
}: {
  data: AdminResponse;
  busy: string;
  onDedupe: () => void;
}) {
  if (data.filterName !== 'duplicates') return null;
  const extras = data.stats.duplicate_extras;
  return (
    <section className="admin-duplicate-guide" aria-label="Duplicate resolution">
      <div>
        <p className="eyebrow">Duplicate cleanup</p>
        <h2>Resolve exact duplicate uploads</h2>
        <p>
          This view only lists extra copies with the same file hash and size. Different qualities
          or releases of the same title are kept out of this cleanup flow.
        </p>
      </div>
      <div className="admin-duplicate-guide-actions">
        <Button type="button" variant="destructive" size="sm" disabled={Boolean(busy) || extras === 0} onClick={onDedupe}>
          {busy === 'dedupe' ? 'Running...' : `Run de-dupe${extras ? ` (${extras})` : ''}`}
        </Button>
        <span>Select rows below to delete individual copies instead.</span>
      </div>
    </section>
  );
}

function AdminItemRow({
  item,
  selected,
  onSelect,
  onToggleHidden,
  onDelete,
  onEdit,
}: {
  item: AdminItem;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onToggleHidden: () => void;
  onDelete: () => void;
  onEdit: () => void;
}) {
  const duplicateKind = item.duplicateExtra ? 'Duplicate copy' : 'Keeper copy';
  const duplicateLabel = item.duplicateReason
    ? `${duplicateKind}: ${item.duplicateReason}${item.duplicateGroupSize ? ` (${item.duplicateGroupSize})` : ''}`
    : duplicateKind;
  const deleteLabel = item.duplicateExtra ? 'Delete copy' : 'Delete';
  return (
    <article className={['admin-row', item.hidden ? 'hidden-row' : '', item.duplicate ? 'duplicate-row' : ''].filter(Boolean).join(' ')}>
      <label className="admin-row-check">
        <Checkbox
          checked={selected}
          onCheckedChange={(checked) => onSelect(checked === true)}
          aria-label={`Select ${item.title}`}
        />
      </label>
      <div className="admin-row-title">
        <a className="admin-row-art" href={item.watchHref}>
          {item.posterUrl ? <img src={item.posterUrl} alt="" loading="lazy" decoding="async" /> : <FilmIcon />}
        </a>
        <div className="admin-row-copy">
          <a href={item.watchHref}>
            <strong>{item.title}</strong>
          </a>
          <span>{itemSubtitle(item)}</span>
          <small>{item.fileName || `bin:${item.messageId}`}</small>
        </div>
      </div>
      <div className="admin-chip-row admin-row-issues">
        {item.year && <i>{item.year}</i>}
        {item.sourceType && <i className="warn">{item.sourceType}</i>}
        {item.quality && <i>{item.quality}</i>}
        {item.mediaKind === 'audio' && <i>Music</i>}
        {item.hidden && <i>Hidden</i>}
        {item.duplicate && <i className="warn">{duplicateLabel}</i>}
        {item.missingPoster && <i className="warn">No poster</i>}
        {item.missingThumb && <i className="warn">No thumb</i>}
        {item.mediaKind !== 'audio' && (item.subtitleProbePending ? <i>Subtitles unprobed</i> : item.subtitleCount ? <i className="ok">{item.subtitleCount} subtitle{item.subtitleCount === 1 ? '' : 's'}</i> : <i className="warn">No subtitles</i>)}
        {!item.hidden && !item.duplicate && !item.missingPoster && !item.missingThumb && Boolean(item.subtitleCount || item.mediaKind === 'audio' || item.subtitleProbePending) && <i className="ok">No issues</i>}
      </div>
      <span className={item.tmdbId ? 'admin-row-tmdb matched' : 'admin-row-tmdb missing'}>{item.tmdbId ? `TMDB ${item.tmdbId}` : 'No TMDB'}</span>
      <div className="admin-row-actions">
        <Button type="button" variant="ghost" size="sm" onClick={onToggleHidden}>{item.hidden ? 'Unhide' : 'Hide'}</Button>
        <Button type="button" variant="outline" size="sm" onClick={onEdit}>Edit</Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="admin-row-delete"
          onClick={onDelete}
          title={`${deleteLabel} ${item.title}`}
          aria-label={`${deleteLabel} ${item.title}`}
        >
          <TrashIcon />
          <span>{deleteLabel}</span>
        </Button>
      </div>
    </article>
  );
}

// ── Edit Modal ────────────────────────────────────────────────────────────────

function FieldLabel({ name, locked, onUnlock }: { name: string; locked: boolean; onUnlock: () => void }) {
  return (
    <span className="edit-field-label">
      {name}
      {locked && (
        <span className="edit-lock-badge">
          🔒 locked
          <button type="button" onClick={onUnlock} title="Unlock">✕</button>
        </span>
      )}
    </span>
  );
}

function EditModal({
  messageId,
  hasGemini,
  onClose,
  onSaved,
}: {
  messageId: number;
  hasGemini: boolean;
  onClose: () => void;
  onSaved: (updated: AdminItem) => void;
}) {
  type FormState = AdminItemEditPayload & {
    imdbInput: string;
    thumbUrlInput: string;
    aiModel: string;
  };

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [activeSection, setActiveSection] = useState<'identity' | 'metadata' | 'advanced'>('identity');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiFieldLoading, setAiFieldLoading] = useState('');
  const [aiReasoning, setAiReasoning] = useState('');
  const [aiError, setAiError] = useState('');
  const [aiModels, setAiModels] = useState<Array<{ id: string; name: string }>>(getCachedAiModels() || []);
  const [tmdbPreview, setTmdbPreview] = useState<TmdbPreviewResult | null>(null);
  const [tmdbPreviewLoading, setTmdbPreviewLoading] = useState(false);
  const [imdbLoading, setImdbLoading] = useState(false);
  const [imdbError, setImdbError] = useState('');
  const tmdbDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isAudio, setIsAudio] = useState(false);
  const [isBook, setIsBook] = useState(false);
  const [seriesKey, setSeriesKey] = useState('');
  const [introDetecting, setIntroDetecting] = useState(false);
  // Cancels the in-flight intro-detect poll loop; set on unmount.
  const introDetectCancelledRef = useRef<(() => void) | null>(null);
  const [introDetectStatus, setIntroDetectStatus] = useState('');
  const [bookSearchLoading, setBookSearchLoading] = useState(false);
  const [bookMatches, setBookMatches] = useState<BookMetadataCandidate[]>([]);
  const [bookStatus, setBookStatus] = useState('');
  const [subtitleUploading, setSubtitleUploading] = useState(false);
  const [subtitleStatus, setSubtitleStatus] = useState('');
  const [sidecars, setSidecars] = useState<Array<{ binMessageId: number; language: string; label: string }>>([]);
  const [subtitleResults, setSubtitleResults] = useState<SubtitleSearchResult[]>([]);
  const [subtitleSearching, setSubtitleSearching] = useState(false);

  const [form, setForm] = useState<FormState>({
    title: '', year: null, tags: '', description: '', fileName: '',
    seriesTitle: '', season: null, episode: null, episodeEnd: null,
    introStart: null, introEnd: null, recapStart: null, recapEnd: null, chapters: '',
    artist: '', albumTitle: '', trackNumber: null,
    bookSubjects: '', bookCollection: '', bookCollectionOrder: null,
    thumbUrl: '', thumbUrlInput: '', tmdbId: null, tmdbKind: 'movie',
    adminLocked: [], imdbInput: '', aiModel: 'gemini-2.5-flash-lite',
  });

  useEffect(() => {
    const controller = new AbortController();
    fetchAdminItem(messageId, controller.signal)
      .then((data) => {
        const d = data as Record<string, unknown>;
        setSidecars(Array.isArray(d['sidecars']) ? d['sidecars'] as Array<{ binMessageId: number; language: string; label: string }> : []);
        setIsAudio(d['mediaKind'] === 'audio');
        setIsBook(d['mediaKind'] === 'book');
        setSeriesKey(String(d['seriesKey'] || ''));
        setForm((prev) => ({
          ...prev,
          title:        String(d['title'] || ''),
          year:         (d['year'] as number | null) ?? null,
          tags:         Array.isArray(d['tags']) ? (d['tags'] as string[]).join(' ') : '',
          description:  String(d['description'] || ''),
          fileName:     String(d['fileName'] || ''),
          seriesTitle:  String(d['seriesTitle'] || ''),
          season:       (d['season'] as number | null) ?? null,
          episode:      (d['episode'] as number | null) ?? null,
          episodeEnd:   (d['episodeEnd'] as number | null) ?? null,
          introStart:   (d['introStart'] as number | null) ?? null,
          introEnd:     (d['introEnd'] as number | null) ?? null,
          recapStart:   (d['recapStart'] as number | null) ?? null,
          recapEnd:     (d['recapEnd'] as number | null) ?? null,
          chapters:     String(d['chapters'] || ''),
          artist:       String(d['artist'] || ''),
          albumTitle:   String(d['albumTitle'] || ''),
          trackNumber:  (d['trackNumber'] as number | null) ?? null,
          bookSubjects: Array.isArray(d['bookSubjects']) ? (d['bookSubjects'] as string[]).join(', ') : '',
          bookCollection: String(d['bookCollection'] || ''),
          bookCollectionOrder: (d['bookCollectionOrder'] as number | null) ?? null,
          tmdbId:       (d['tmdbId'] as number | null) ?? null,
          tmdbKind:     (d['tmdbKind'] as 'movie' | 'tv') || 'movie',
          adminLocked:  Array.isArray(d['adminLocked']) ? d['adminLocked'] as string[] : [],
        }));
        setLoading(false);
      })
      .catch((err: Error) => {
        if (!controller.signal.aborted) {
          setError(err.message);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [messageId]);

  useEffect(() => {
    if (!hasGemini || getCachedAiModels()) return;
    fetchAiModels()
      .then((models) => { _cachedAiModels = { models, ts: Date.now() }; setAiModels(models); })
      .catch(() => undefined);
  }, [hasGemini]);

  // Cancel pending TMDB preview debounce on unmount.
  useEffect(() => () => {
    if (tmdbDebounceRef.current) clearTimeout(tmdbDebounceRef.current);
  }, []);

  // Cancel the intro-detect poll loop on unmount.
  useEffect(() => () => {
    introDetectCancelledRef.current?.();
  }, []);

  const setField = useCallback(<K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  }, []);

  const unlockField = (field: string) => {
    setForm((prev) => ({ ...prev, adminLocked: prev.adminLocked.filter((f) => f !== field) }));
  };

  // Always holds the latest tmdbKind so the debounced preview reads current, not stale, kind.
  const tmdbKindRef = useRef(form.tmdbKind);
  useEffect(() => { tmdbKindRef.current = form.tmdbKind; }, [form.tmdbKind]);

  const handleTmdbIdChange = (value: string) => {
    const num = value ? parseInt(value, 10) : null;
    setField('tmdbId', isNaN(num as number) ? null : num);
    if (tmdbDebounceRef.current) clearTimeout(tmdbDebounceRef.current);
    if (num && num > 0) {
      tmdbDebounceRef.current = setTimeout(() => {
        setTmdbPreviewLoading(true);
        fetchTmdbPreview(num, tmdbKindRef.current)
          .then(setTmdbPreview)
          .catch(() => setTmdbPreview(null))
          .finally(() => setTmdbPreviewLoading(false));
      }, 500);
    } else {
      setTmdbPreview(null);
    }
  };

  const handleTmdbKindChange = (kind: 'movie' | 'tv') => {
    setField('tmdbKind', kind);
    if (form.tmdbId) {
      setTmdbPreviewLoading(true);
      fetchTmdbPreview(form.tmdbId, kind)
        .then(setTmdbPreview)
        .catch(() => setTmdbPreview(null))
        .finally(() => setTmdbPreviewLoading(false));
    }
  };

  const handleResolveImdb = async () => {
    if (!form.imdbInput.trim()) return;
    setImdbLoading(true);
    setImdbError('');
    try {
      const res = await resolveTmdbImdb(form.imdbInput.trim());
      if (res.error) { setImdbError(res.error); return; }
      setForm((prev) => ({ ...prev, tmdbId: res.tmdb_id, tmdbKind: res.kind as 'movie' | 'tv' }));
      setTmdbPreviewLoading(true);
      fetchTmdbPreview(res.tmdb_id, res.kind)
        .then(setTmdbPreview)
        .catch(() => setTmdbPreview(null))
        .finally(() => setTmdbPreviewLoading(false));
    } catch (err) {
      setImdbError(err instanceof Error ? err.message : 'Resolve failed');
    } finally {
      setImdbLoading(false);
    }
  };

  const applyAiSuggestion = useCallback((res: AiSuggestResponse) => {
    if (res.reasoning) setAiReasoning(res.reasoning);
    setForm((prev) => ({
      ...prev,
      ...(res.title       && { title: res.title }),
      ...(res.year        && { year: res.year }),
      ...(res.file_name   && { fileName: res.file_name }),
      ...(res.series_title && { seriesTitle: res.series_title }),
      ...(res.season      && { season: res.season }),
      ...(res.episode     && { episode: res.episode }),
      ...(res.tags        && { tags: res.tags }),
      ...(res.description && { description: res.description }),
      ...(res.artist      && { artist: res.artist }),
      ...(res.album_title && { albumTitle: res.album_title }),
      ...(res.track_number && { trackNumber: res.track_number }),
    }));
  }, []);

  const handleAiSuggest = async () => {
    setAiLoading(true);
    setAiError('');
    setAiReasoning('');
    try {
      const res: AiSuggestResponse = await aiSuggestItem(messageId, form.aiModel);
      if (res.error) { setAiError(res.error); return; }
      applyAiSuggestion(res);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI suggest failed');
    } finally {
      setAiLoading(false);
    }
  };

  const handleAiFieldSuggest = async (field: string) => {
    setAiFieldLoading(field);
    setAiError('');
    try {
      const res: AiSuggestResponse = await aiSuggestItem(messageId, form.aiModel, field);
      if (res.error) { setAiError(res.error); return; }
      applyAiSuggestion(res);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI suggest failed');
    } finally {
      setAiFieldLoading('');
    }
  };

  const aiFieldButton = (field: string, label: string) => hasGemini ? (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="edit-ai-field-btn"
      onClick={() => void handleAiFieldSuggest(field)}
      disabled={Boolean(aiFieldLoading) || aiLoading}
    >
      {aiFieldLoading === field ? '...' : label}
    </Button>
  ) : null;

  const handleSave = async () => {
    if (!form.title.trim()) { setError('Title is required'); return; }
    setSaving(true);
    setError('');
    try {
      const payload: AdminItemEditPayload = {
        title: form.title, year: form.year, tags: form.tags, description: form.description,
        fileName: form.fileName, seriesTitle: form.seriesTitle,
        season: form.season, episode: form.episode, episodeEnd: form.episodeEnd,
        introStart: form.introStart, introEnd: form.introEnd,
        recapStart: form.recapStart, recapEnd: form.recapEnd, chapters: form.chapters,
        artist: form.artist, albumTitle: form.albumTitle, trackNumber: form.trackNumber,
        bookSubjects: form.bookSubjects, bookCollection: form.bookCollection, bookCollectionOrder: form.bookCollectionOrder,
        thumbUrl: form.thumbUrlInput,
        tmdbId: form.tmdbId, tmdbKind: form.tmdbKind, adminLocked: form.adminLocked,
      };
      const res = await saveAdminItem(messageId, payload);
      if (res.item) onSaved(res.item as AdminItem);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  const handleBookSearch = async () => {
    const query = form.title.trim() || form.fileName.replace(/\.[^.]+$/, '').trim();
    if (query.length < 2) { setError('Enter a title before searching book catalogues.'); return; }
    setBookSearchLoading(true); setBookStatus(''); setError('');
    try {
      const result = await searchAdminBooks(query);
      setBookMatches(result.items || []);
      setBookStatus(result.items?.length ? 'Choose the matching edition below.' : 'No matches found. Try a shorter title.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Book catalogue search failed');
    } finally { setBookSearchLoading(false); }
  };

  const handleBookApply = async (candidate: BookMetadataCandidate) => {
    setBookSearchLoading(true); setBookStatus(''); setError('');
    try {
      const result = await applyAdminBookMetadata(messageId, candidate);
      if (result.item) onSaved(result.item as AdminItem);
      setForm((prev) => ({
        ...prev,
        title: candidate.title,
        year: candidate.year ?? prev.year,
        description: candidate.description || prev.description,
        bookSubjects: candidate.subjects.join(', '),
      }));
      setBookMatches([]); setBookStatus('Metadata applied. Save only if you want additional manual edits.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not apply book metadata');
    } finally { setBookSearchLoading(false); }
  };

  const handleSubtitleUpload = async (file: File | null | undefined) => {
    if (!file) return;
    setSubtitleUploading(true);
    setError('');
    setSubtitleStatus('');
    try {
      const result = await uploadAdminSubtitle(messageId, file);
      if (result.item) {
        const item = result.item as AdminItem;
        onSaved(item);
        setSidecars(item.sidecars || []);
      }
      setSubtitleStatus(result.message || `Attached ${file.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Subtitle upload failed');
    } finally {
      setSubtitleUploading(false);
    }
  };

  const findOnlineSubtitles = async () => {
    setSubtitleSearching(true);
    setSubtitleStatus('');
    try {
      const response = await searchAdminSubtitles(messageId);
      setSubtitleResults(response.results);
      setSubtitleStatus(response.results.length ? 'Choose a release to attach for every viewer.' : 'No matching subtitles found online.');
    } catch (err) {
      setSubtitleStatus(err instanceof Error ? err.message : 'Could not search subtitles.');
    } finally {
      setSubtitleSearching(false);
    }
  };

  const handleSubtitleFetch = async (result: SubtitleSearchResult) => {
    setSubtitleUploading(true);
    setError('');
    try {
      const response = await fetchAdminSubtitle(messageId, result.id);
      if (response.item) {
        const item = response.item as AdminItem;
        onSaved(item);
        setSidecars(item.sidecars || []);
      }
      setSubtitleResults([]);
      setSubtitleStatus(response.message || `Attached ${result.label || result.language || 'subtitle'}`);
    } catch (err) {
      setSubtitleStatus(err instanceof Error ? err.message : 'Could not fetch subtitle.');
    } finally {
      setSubtitleUploading(false);
    }
  };

  const handleSubtitleDelete = async (binMessageId: number) => {
    setSubtitleUploading(true);
    setError('');
    try {
      const result = await deleteAdminSubtitle(messageId, binMessageId);
      if (result.item) {
        const item = result.item as AdminItem;
        onSaved(item);
        setSidecars(item.sidecars || []);
      }
      setSubtitleStatus(result.message || 'Removed subtitle');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove subtitle');
    } finally {
      setSubtitleUploading(false);
    }
  };

  return (
    <Dialog open onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}>
      <DialogContent className="edit-modal-panel" aria-describedby={undefined}>
        <div className="edit-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <DialogTitle style={{ flex: 1 }}>Edit bin:{messageId}</DialogTitle>
            {hasGemini && (
              <div className="edit-ai-row" style={{ margin: 0 }}>
                <Select value={form.aiModel} onValueChange={(value) => setField('aiModel', value)} disabled={!aiModels.length}>
                  <SelectTrigger className="edit-field-input"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {aiModels.map((m) => <SelectItem key={m.id} value={m.id}>{m.name}</SelectItem>)}
                    {!aiModels.length && <SelectItem value="gemini-2.5-flash-lite">gemini-2.5-flash-lite</SelectItem>}
                  </SelectContent>
                </Select>
                <Button type="button" size="sm" onClick={handleAiSuggest} disabled={aiLoading}>
                  {aiLoading ? '⏳ Searching…' : '✨ Suggest'}
                </Button>
              </div>
            )}
            <DialogClose asChild><Button className="modal-close" variant="ghost" size="icon-sm" type="button" aria-label="Close"><XIcon /></Button></DialogClose>
          </div>
        </div>
        <Tabs value={activeSection} onValueChange={(value) => setActiveSection(value as typeof activeSection)}>
        <TabsList className="edit-modal-tabs" aria-label="Edit sections">
          {(['identity', 'metadata', 'advanced'] as const).map((s) => (
            <TabsTrigger
              key={s}
              value={s}
              className="edit-modal-tab-btn"
              onClick={() => setActiveSection(s)}
            >
              {s === 'identity' ? 'Identity' : s === 'metadata' ? (isAudio ? 'Music' : isBook ? 'Book' : 'Metadata') : 'Advanced'}
            </TabsTrigger>
          ))}
        </TabsList>
        </Tabs>

        <div className="edit-modal-body">
          {loading && <LoadingRows />}
          {!loading && (
            <>
              {(error || aiError) && <p className="edit-error">{error || aiError}</p>}
              {aiReasoning && <p className="edit-ai-reasoning"><strong>AI:</strong> {aiReasoning}</p>}

              {/* ── Identity tab ── */}
              {activeSection === 'identity' && (
                <>
                  <label className="edit-field">
                    <FieldLabel name="Title" locked={form.adminLocked.includes('title')} onUnlock={() => unlockField('title')} />
                    <div className="edit-field-row">
                      <input className="edit-field-input" value={form.title} onChange={(e) => setField('title', e.currentTarget.value)} required />
                      {aiFieldButton('title', 'Title')}
                    </div>
                  </label>
                  <label className="edit-field edit-field-narrow">
                    <FieldLabel name="Year" locked={form.adminLocked.includes('year')} onUnlock={() => unlockField('year')} />
                    <input className="edit-field-input" type="number" min="1900" max="2099" value={form.year ?? ''} onChange={(e) => setField('year', e.currentTarget.value ? parseInt(e.currentTarget.value) : null)} />
                  </label>
                  <label className="edit-field">
                    <span className="edit-field-label">Tags</span>
                    <div className="edit-field-row">
                      <input className="edit-field-input" value={form.tags} onChange={(e) => setField('tags', e.currentTarget.value)} placeholder="space-separated, no # prefix" />
                      {aiFieldButton('tags', 'Tags')}
                    </div>
                  </label>
                  <label className="edit-field">
                    <span className="edit-field-label">Description</span>
                    <div className="edit-field-row edit-field-row-top">
                      <textarea className="edit-field-input" rows={3} value={form.description} onChange={(e) => setField('description', e.currentTarget.value)} />
                      {aiFieldButton('description', 'Write')}
                    </div>
                  </label>
                  <label className="edit-field">
                    <span className="edit-field-label">Display name <span className="edit-field-hint">(filename override)</span></span>
                    <div className="edit-field-row">
                      <input className="edit-field-input" value={form.fileName} onChange={(e) => setField('fileName', e.currentTarget.value)} />
                      {aiFieldButton('file_name', 'Clean')}
                    </div>
                  </label>
                </>
              )}

              {/* ── Metadata tab ── */}
              {activeSection === 'metadata' && (
                <>
                  {isAudio ? (
                    <div className="edit-section">
                      <p className="edit-section-label">Music</p>
                      <label className="edit-field">
                        <span className="edit-field-label">Artist</span>
                        <div className="edit-field-row">
                          <input className="edit-field-input" value={form.artist} onChange={(e) => setField('artist', e.currentTarget.value)} />
                          {aiFieldButton('artist', 'Artist')}
                        </div>
                      </label>
                      <label className="edit-field">
                        <span className="edit-field-label">Album</span>
                        <div className="edit-field-row">
                          <input className="edit-field-input" value={form.albumTitle} onChange={(e) => setField('albumTitle', e.currentTarget.value)} />
                          {aiFieldButton('album_title', 'Album')}
                        </div>
                      </label>
                      <label className="edit-field edit-field-narrow">
                        <span className="edit-field-label">Track #</span>
                        <div className="edit-field-row">
                          <input className="edit-field-input" type="number" min="1" value={form.trackNumber ?? ''} onChange={(e) => setField('trackNumber', e.currentTarget.value ? parseInt(e.currentTarget.value) : null)} />
                          {aiFieldButton('track_number', 'Track')}
                        </div>
                      </label>
                    </div>
                  ) : isBook ? (
                    <div className="edit-section">
                      <p className="edit-section-label">Book metadata</p>
                      <p className="edit-field-hint">Find the exact edition via Open Library or Google Books, then curate its public genres and collection below.</p>
                      <div className="edit-field-row" style={{ marginTop: '0.75rem' }}>
                        <Button type="button" size="sm" onClick={() => void handleBookSearch()} disabled={bookSearchLoading}>
                          {bookSearchLoading ? 'Searching…' : 'Search book catalogues'}
                        </Button>
                        {bookStatus && <span className="edit-field-hint">{bookStatus}</span>}
                      </div>
                      {bookMatches.length > 0 && <div className="edit-tmdb-preview" style={{ display: 'block', marginTop: '0.75rem' }}>
                        {bookMatches.map((match) => (
                          <div key={match.key} className="edit-field-row" style={{ alignItems: 'center', padding: '0.45rem 0', borderBottom: '1px solid var(--border)' }}>
                            {match.coverUrl && <img src={match.coverUrl.startsWith('openlibrary-cover:') ? `/api/openlibrary-cover/${match.coverUrl.replace('openlibrary-cover:', '')}` : `/api/google-books-cover/${match.key.replace('google:', '')}`} alt="" style={{ width: 34, height: 48, objectFit: 'cover', borderRadius: 3 }} />}
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <strong>{match.title}</strong>{match.year ? ` (${match.year})` : ''}
                              <p className="edit-field-hint">{match.authors.join(', ') || 'Author unavailable'}{match.publisher ? ` · ${match.publisher}` : ''}{match.subjects.length ? ` · ${match.subjects.slice(0, 2).join(' · ')}` : ''}</p>
                            </div>
                            <Button type="button" variant="outline" size="sm" onClick={() => void handleBookApply(match)} disabled={bookSearchLoading}>Use</Button>
                          </div>
                        ))}
                      </div>}
                      <div className="edit-field-row" style={{ marginTop: '1rem' }}>
                        <label className="edit-field" style={{ flex: 1 }}>
                          <span className="edit-field-label">Genres <span className="edit-field-hint">comma separated</span></span>
                          <input className="edit-field-input" value={form.bookSubjects} onChange={(e) => setField('bookSubjects', e.currentTarget.value)} placeholder="Technology, Artificial intelligence" />
                        </label>
                        <label className="edit-field" style={{ flex: 1 }}>
                          <span className="edit-field-label">Collection</span>
                          <input className="edit-field-input" value={form.bookCollection} onChange={(e) => setField('bookCollection', e.currentTarget.value)} placeholder="Machine learning essentials" />
                        </label>
                        <label className="edit-field edit-field-narrow">
                          <span className="edit-field-label">Order</span>
                          <input className="edit-field-input" type="number" min="0" max="100000" value={form.bookCollectionOrder ?? ''} onChange={(e) => setField('bookCollectionOrder', e.currentTarget.value ? parseInt(e.currentTarget.value, 10) : null)} />
                        </label>
                      </div>
                    </div>
                  ) : (
                    <div className="edit-section">
                      <p className="edit-section-label">Series <span className="edit-field-hint">(groups into a /series/ page)</span></p>
                      <label className="edit-field">
                        <FieldLabel name="Series title" locked={form.adminLocked.includes('series_title')} onUnlock={() => unlockField('series_title')} />
                        <input className="edit-field-input" value={form.seriesTitle} onChange={(e) => setField('seriesTitle', e.currentTarget.value)} />
                      </label>
                      <div className="edit-field-row">
                        <label className="edit-field">
                          <span className="edit-field-label">Season</span>
                          <input className="edit-field-input" type="number" min="1" value={form.season ?? ''} onChange={(e) => setField('season', e.currentTarget.value ? parseInt(e.currentTarget.value) : null)} />
                        </label>
                        <label className="edit-field">
                          <span className="edit-field-label">Ep start</span>
                          <input className="edit-field-input" type="number" min="0" value={form.episode ?? ''} onChange={(e) => setField('episode', e.currentTarget.value ? parseInt(e.currentTarget.value) : null)} />
                        </label>
                        <label className="edit-field">
                          <span className="edit-field-label">Ep end</span>
                          <input className="edit-field-input" type="number" min="2" value={form.episodeEnd ?? ''} onChange={(e) => setField('episodeEnd', e.currentTarget.value ? parseInt(e.currentTarget.value) : null)} />
                        </label>
                      </div>
                    </div>
                  )}
                  {!isBook && <div className="edit-section">
                    <p className="edit-section-label">TMDB</p>
                    <label className="edit-field">
                      <span className="edit-field-label">IMDb id or URL</span>
                      <div className="edit-field-row">
                        <input className="edit-field-input" style={{ flex: 1 }} value={form.imdbInput} onChange={(e) => setField('imdbInput', e.currentTarget.value)} placeholder="tt1234567 or https://imdb.com/title/tt1234567/" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void handleResolveImdb(); } }} />
                        <Button type="button" size="sm" onClick={() => void handleResolveImdb()} disabled={imdbLoading}>
                          {imdbLoading ? 'Resolving…' : 'Resolve →'}
                        </Button>
                      </div>
                      {imdbError && <p className="edit-error" style={{ marginTop: '0.25rem' }}>{imdbError}</p>}
                    </label>
                    <div className="edit-field-row" style={{ marginTop: '0.5rem' }}>
                      <label className="edit-field" style={{ flex: 1 }}>
                        <span className="edit-field-label">TMDB id</span>
                        <input className="edit-field-input" type="number" min="1" value={form.tmdbId ?? ''} onChange={(e) => handleTmdbIdChange(e.currentTarget.value)} placeholder="e.g. 27205" />
                      </label>
                      <label className="edit-field">
                        <span className="edit-field-label">Kind</span>
                        <Select value={form.tmdbKind} onValueChange={(value) => handleTmdbKindChange(value as 'movie' | 'tv')}>
                          <SelectTrigger className="edit-field-input"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="movie">Movie</SelectItem>
                            <SelectItem value="tv">TV</SelectItem>
                          </SelectContent>
                        </Select>
                      </label>
                    </div>
                    {tmdbPreviewLoading && <p className="edit-field-hint" style={{ marginTop: '0.5rem' }}>Fetching from TMDB…</p>}
                    {tmdbPreview && !tmdbPreviewLoading && (
                      <div className="edit-tmdb-preview">
                        {tmdbPreview.poster_path && <img src={tmdbImageUrl(tmdbPreview.poster_path, 'w92')} alt="" />}
                        <div>
                          <p><strong>{tmdbPreview.title}</strong>{tmdbPreview.year ? ` (${tmdbPreview.year})` : ''}</p>
                          <p className="edit-field-hint">{tmdbPreview.kind}{tmdbPreview.imdb_id ? ` · ${tmdbPreview.imdb_id}` : ''}</p>
                          <p className="edit-field-hint" style={{ WebkitLineClamp: 3, display: '-webkit-box', WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{tmdbPreview.overview}</p>
                        </div>
                      </div>
                    )}
                  </div>}
                </>
              )}

              {/* ── Advanced tab ── */}
              {activeSection === 'advanced' && (
                <>
                  <div className="edit-section">
                    <p className="edit-section-label">Thumbnail <span className="edit-field-hint">(paste URL to override)</span></p>
                    <div className="edit-field-row">
                      <input className="edit-field-input" style={{ flex: 1 }} value={form.thumbUrlInput} onChange={(e) => setField('thumbUrlInput', e.currentTarget.value)} placeholder="https://image.tmdb.org/t/p/w500/… or any .jpg URL" />
                      <Button type="button" variant="outline" size="sm" onClick={() => setField('thumbUrlInput', '__clear__')}>Clear</Button>
                    </div>
                  </div>
                  {!isAudio && !isBook && (
                    <>
                      <div className="edit-section">
                        <p className="edit-section-label">
                          Playback markers
                          {seriesKey && !isAudio && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              style={{ marginLeft: '0.5rem' }}
                              disabled={introDetecting}
                              onClick={async () => {
                                setIntroDetecting(true);
                                setIntroDetectStatus('Starting detection…');
                                // Cancelled when the component unmounts or a
                                // newer detection starts — without this the
                                // for(;;) poll kept firing fetchAdminStatus
                                // every 2s (up to ~10 min of server-side
                                // fingerprinting) into a dead component.
                                let cancelled = false;
                                introDetectCancelledRef.current = () => { cancelled = true; };
                                let consecutiveErrors = 0;
                                try {
                                  const res = await fetch(`/api/app/admin/series/${encodeURIComponent(seriesKey)}/detect-intro`, { method: 'POST' });
                                  const body = await res.json().catch(() => ({}));
                                  if (!res.ok) {
                                    setIntroDetectStatus(body.error || `Failed (${res.status})`);
                                    return;
                                  }
                                  // Fingerprinting streams up to 10 min of audio
                                  // per episode server-side — poll the admin
                                  // status endpoint for live progress until the
                                  // per-series run finishes.
                                  const total = body.episodes ?? 0;
                                  for (;;) {
                                    if (cancelled) return;
                                    await new Promise<void>((resolve) => setTimeout(resolve, 2000));
                                    if (cancelled) return;
                                    let s = undefined;
                                    try {
                                      s = (await fetchAdminStatus()).intro_detect;
                                      consecutiveErrors = 0;
                                    } catch {
                                      // Transient poll errors are expected, but a
                                      // dead endpoint must not poll forever.
                                      consecutiveErrors += 1;
                                      if (consecutiveErrors >= 5) {
                                        setIntroDetectStatus('Lost contact with the server — detection may still be running.');
                                        return;
                                      }
                                      continue;
                                    }
                                    if (!s?.series_running) {
                                      if (s?.series_error) {
                                        setIntroDetectStatus(`Detection failed: ${s.series_error}`);
                                      } else {
                                        const found = s?.series_done_count ?? 0;
                                        setIntroDetectStatus(
                                          found > 0
                                            ? `Detected intros on ${found}/${total} episodes — reload the item to see values`
                                            : `No recurring intro found across ${total} episodes`,
                                        );
                                      }
                                      break;
                                    }
                                    setIntroDetectStatus(`Detecting… ${s.series_done_count ?? 0}/${s.series_total ?? total} episodes`);
                                  }
                                } catch {
                                  setIntroDetectStatus('Detection request failed');
                                } finally {
                                  introDetectCancelledRef.current = null;
                                  setIntroDetecting(false);
                                }
                              }}
                            >
                              {introDetecting ? 'Detecting…' : 'Auto-detect from this series'}
                            </Button>
                          )}
                        </p>
                        <div className="edit-field-row">
                          <label className="edit-field">
                            <span className="edit-field-label">Intro start</span>
                            <input className="edit-field-input" type="number" min="0" step="0.5" value={form.introStart ?? ''} onChange={(e) => setField('introStart', e.currentTarget.value ? parseFloat(e.currentTarget.value) : null)} />
                          </label>
                          <label className="edit-field">
                            <span className="edit-field-label">Intro end</span>
                            <input className="edit-field-input" type="number" min="0" step="0.5" value={form.introEnd ?? ''} onChange={(e) => setField('introEnd', e.currentTarget.value ? parseFloat(e.currentTarget.value) : null)} />
                          </label>
                        </div>
                        <div className="edit-field-row">
                          <label className="edit-field">
                            <span className="edit-field-label">Recap start</span>
                            <input className="edit-field-input" type="number" min="0" step="0.5" value={form.recapStart ?? ''} onChange={(e) => setField('recapStart', e.currentTarget.value ? parseFloat(e.currentTarget.value) : null)} />
                          </label>
                          <label className="edit-field">
                            <span className="edit-field-label">Recap end</span>
                            <input className="edit-field-input" type="number" min="0" step="0.5" value={form.recapEnd ?? ''} onChange={(e) => setField('recapEnd', e.currentTarget.value ? parseFloat(e.currentTarget.value) : null)} />
                          </label>
                        </div>
                        {introDetectStatus && <p className="edit-field-hint" role="status">{introDetectStatus}</p>}
                      </div>
                      <div className="edit-section">
                        <p className="edit-section-label">Chapters <span className="edit-field-hint">one per line: 75 Opening</span></p>
                        <textarea
                          className="edit-field-input"
                          rows={5}
                          value={form.chapters}
                          onChange={(e) => setField('chapters', e.currentTarget.value)}
                          placeholder={'0 Opening\n75 First turn\n180 Final scene'}
                        />
                      </div>
                      <div className="edit-section">
                        <p className="edit-section-label">Sidecar subtitles <span className="edit-field-hint">you can attach multiple language tracks</span></p>
                        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <label className="secondary-action compact-action" style={{ display: 'inline-flex', cursor: subtitleUploading ? 'wait' : 'pointer' }}>
                            <input
                              hidden
                              type="file"
                              accept=".srt,.vtt,text/vtt,application/x-subrip"
                              disabled={subtitleUploading}
                              onChange={(event) => void handleSubtitleUpload(event.currentTarget.files?.[0])}
                            />
                            {subtitleUploading ? 'Uploading…' : 'Upload subtitle'}
                          </label>
                          <Button type="button" variant="outline" size="sm" disabled={subtitleUploading || subtitleSearching} onClick={() => void findOnlineSubtitles()}>
                            <SearchIcon />
                            {subtitleSearching ? 'Searching…' : subtitleResults.length ? 'Search again' : 'Find online'}
                          </Button>
                        </div>
                        {subtitleStatus && <p className="edit-field-hint" style={{ marginTop: '0.5rem' }}>{subtitleStatus}</p>}
                        {subtitleResults.length > 0 && (
                          <div className="edit-field-hint" style={{ marginTop: '0.75rem', display: 'grid', gap: '0.3rem' }}>
                            {Object.entries(
                              subtitleResults.reduce<Record<string, typeof subtitleResults>>((acc, result) => {
                                const lang = result.language || 'und';
                                (acc[lang] = acc[lang] || []).push(result);
                                return acc;
                              }, {}),
                            ).map(([lang, langResults]) => (
                              <div key={lang} style={{ display: 'grid', gap: '0.3rem' }}>
                                <strong style={{ fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.04em', color: '#fdba74' }}>{langResults[0]?.label || lang}</strong>
                                {langResults.map((result) => (
                                  <div key={result.id} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem 0.75rem', alignItems: 'center', flexWrap: 'wrap' }}>
                                    <span style={{ color: 'var(--muted)', overflowWrap: 'anywhere' }}>{[result.release, result.source].filter(Boolean).join(' · ') || result.fileName}</span>
                                    <Button type="button" variant="outline" size="sm" style={{ flexShrink: 0, marginLeft: 'auto' }} disabled={subtitleUploading} onClick={() => void handleSubtitleFetch(result)}>Attach</Button>
                                  </div>
                                ))}
                              </div>
                            ))}
                          </div>
                        )}
                        {sidecars.length > 0 && (
                          <div className="edit-field-hint" style={{ marginTop: '0.75rem' }}>
                            {sidecars.map((sidecar) => (
                              <div key={sidecar.binMessageId} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.75rem', alignItems: 'center', marginTop: '0.35rem' }}>
                                <span>{sidecar.label} ({sidecar.language})</span>
                                <Button type="button" variant="outline" size="sm" disabled={subtitleUploading} onClick={() => void handleSubtitleDelete(sidecar.binMessageId)}>Remove</Button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </>
          )}
        </div>

        <div className="edit-modal-footer">
          <Button type="button" variant="destructive" size="sm" style={{ marginRight: 'auto' }} onClick={async () => { if (!confirm('Clear all TMDB enrichment for this item?')) return; try { const res = await clearAdminItemTmdb(messageId); if (res.item) onSaved(res.item as AdminItem); onClose(); } catch (_) { /* ignore */ } }}>
            Clear TMDB
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="button" onClick={() => void handleSave()} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function AdminList({
  data,
  selected,
  setSelected,
  onToggleHidden,
  onDelete,
  onEdit,
  updateParam,
}: {
  data: AdminResponse;
  selected: Set<number>;
  setSelected: (next: Set<number>) => void;
  onToggleHidden: (item: AdminItem) => void;
  onDelete: (item: AdminItem) => void;
  onEdit: (item: AdminItem) => void;
  updateParam: (patch: Record<string, string | number | null>) => void;
}) {
  const allPageSelected = data.items.length > 0 && data.items.every((item) => selected.has(item.messageId));
  const toggleAll = (checked: boolean) => {
    const next = new Set(selected);
    for (const item of data.items) {
      if (checked) next.add(item.messageId);
      else next.delete(item.messageId);
    }
    setSelected(next);
  };

  return (
    <section className="admin-panel admin-list-panel">
      <div className="admin-list-head">
        <label>
          <Checkbox checked={allPageSelected} onCheckedChange={(checked) => toggleAll(checked === true)} aria-label="Select all visible catalogue items" />
          <span>{data.filteredCount.toLocaleString()} results</span>
        </label>
        <span>Page {data.page} of {data.totalPages}</span>
      </div>
      <div className="admin-table-head" aria-hidden="true">
        <span />
        <span />
        <span>Title</span>
        <span>Details</span>
        <span>Actions</span>
      </div>
      <div className="admin-list">
        {data.items.length ? (
          data.items.map((item) => (
            <AdminItemRow
              key={item.messageId}
              item={item}
              selected={selected.has(item.messageId)}
              onSelect={(checked) => {
                const next = new Set(selected);
                if (checked) next.add(item.messageId);
                else next.delete(item.messageId);
                setSelected(next);
              }}
              onToggleHidden={() => onToggleHidden(item)}
              onDelete={() => onDelete(item)}
              onEdit={() => onEdit(item)}
            />
          ))
        ) : (
          <div className="admin-empty-list">
            <strong>No matching items</strong>
            <span>Adjust the search or filters to widen the catalogue view.</span>
          </div>
        )}
      </div>
      <div className="admin-pagination">
        <Button type="button" variant="outline" size="sm" disabled={data.page <= 1} onClick={() => updateParam({ page: data.page - 1 })}>Prev</Button>
        <span>{((data.page - 1) * data.pageSize) + 1}-{((data.page - 1) * data.pageSize) + data.items.length} of {data.filteredCount}</span>
        <Button type="button" variant="outline" size="sm" disabled={data.page >= data.totalPages} onClick={() => updateParam({ page: data.page + 1 })}>Next</Button>
      </div>
    </section>
  );
}

export function AdminPage({
  user,
  data,
  loading,
  error,
  locationSearch,
  navigate,
  onSignIn,
  reload,
  updateData,
}: {
  user: User | null;
  data: AdminResponse | null;
  loading: boolean;
  error: string;
  locationSearch: string;
  navigate: Navigate;
  onSignIn: () => void;
  reload: () => void | (() => void);
  updateData: (updater: (current: AdminResponse | null) => AdminResponse | null) => void;
}) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const tab = new URLSearchParams(locationSearch).get('tab');
  const visibleIds = useMemo(() => new Set(data?.items.map((item) => item.messageId) || []), [data]);
  const pipelineRunning = statusRunning(data?.status);

  useEffect(() => {
    if (data) setQuery(data.searchQ);
  }, [data?.searchQ]);

  useEffect(() => {
    setSelected((current) => {
      const next = new Set<number>();
      current.forEach((id) => {
        if (visibleIds.has(id)) next.add(id);
      });
      return next.size === current.size ? current : next;
    });
  }, [visibleIds]);

  useEffect(() => {
    if (!pipelineRunning) return undefined;
    const timer = window.setInterval(() => {
      fetchAdminStatus()
        .then((status) => updateData((current) => current ? { ...current, status } : current))
        .catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [pipelineRunning, updateData]);

  if (!user || !user.is_admin) {
    return <AdminGate user={user} onSignIn={onSignIn} />;
  }

  const updateParam = (patch: Record<string, string | number | null>) => {
    const params = new URLSearchParams(locationSearch);
    Object.entries(patch).forEach(([key, value]) => {
      if (value === null || value === '' || (key === 'page' && Number(value) <= 1)) {
        params.delete(key);
      } else {
        params.set(key, String(value));
      }
    });
    navigate(adminUrl(params));
  };

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    updateParam({ q: query.trim(), page: 1 });
  };

  const runSelectedAction = async (
    action: string,
    payload: Record<string, unknown> = {},
    confirmMessage?: string,
  ) => {
    if (confirmMessage && !window.confirm(confirmMessage)) return;
    setBusy(action);
    setNotice('');
    try {
      const response = await runAdminAction({ action, ids: selectedIds(selected), ...payload });
      setNotice(response.message);
      if (response.status) {
        updateData((current) => current ? { ...current, status: response.status! } : current);
      }
      setSelected(new Set());
      reload();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusy('');
    }
  };

  const runSingleHiddenAction = async (item: AdminItem) => {
    const action = item.hidden ? 'unhide' : 'hide';
    setBusy(`${action}:${item.messageId}`);
    setNotice('');
    try {
      const response = await runAdminAction({ action, ids: [item.messageId] });
      setNotice(response.message);
      reload();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusy('');
    }
  };

  const runSingleDeleteAction = async (item: AdminItem) => {
    if (!window.confirm(`Delete "${item.title}" from BIN and the catalogue? This cannot be undone.`)) return;
    setBusy(`delete:${item.messageId}`);
    setNotice('');
    try {
      const response = await runAdminAction({ action: 'delete', ids: [item.messageId] });
      setNotice(response.message);
      setSelected((current) => {
        const next = new Set(current);
        next.delete(item.messageId);
        return next;
      });
      reload();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setBusy('');
    }
  };

  const runMaintenanceAction = async (action: string, confirmMessage?: string) => {
    if (confirmMessage && !window.confirm(confirmMessage)) return;
    setBusy(action);
    setNotice('');
    try {
      const response = await runAdminMaintenance(action);
      setNotice(response.message);
      if (response.status) {
        updateData((current) => current ? { ...current, status: response.status! } : current);
      }
      reload();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Operation failed');
    } finally {
      setBusy('');
    }
  };

  const runMergeSeriesAction = async (sourceKey: string, targetKey: string) => {
    setBusy('merge-series');
    setNotice('');
    try {
      const response = await mergeAdminSeries(sourceKey, targetKey);
      setNotice(`Merged ${response.merged} episode${response.merged === 1 ? '' : 's'} into ${response.target_title}`);
      reload();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Merge failed');
      throw err;
    } finally {
      setBusy('');
    }
  };

  return (
    <main className="admin-main">
      {loading && !data && <LoadingRows variant="detail" />}
      {error && <ErrorPanel message={error} />}

      {data && (
        <>
          <AdminHero data={data} />
          {notice && <p className="admin-notice" role="status">{notice}</p>}
          {tab === 'ops' ? (
            <section className="admin-workspace admin-ops-rail" aria-label="Operations">
              <AdminJobCenter status={data.status} busy={busy} onRun={runMaintenanceAction} />
              <MaintenancePanel busy={busy} status={data.status} onRun={runMaintenanceAction} onMergeSeries={runMergeSeriesAction} />
            </section>
          ) : (
            <section className="admin-workspace" aria-label="Catalogue worklist">
              {pipelineRunning && (
                <div className="admin-pipeline-banner">
                  <span className="pipeline-dot" />
                  Pipeline running —{' '}
                  <a href="/admin?tab=ops">view status</a>
                </div>
              )}
              <AdminControls
                data={data}
                query={query}
                setQuery={setQuery}
                onSubmit={submitSearch}
                updateParam={updateParam}
              />
              <DuplicateResolutionBanner
                data={data}
                busy={busy}
                onDedupe={() => runMaintenanceAction(
                  'dedupe',
                  'Run de-dupe? This deletes exact duplicate uploads from BIN and keeps the oldest copy.',
                )}
              />
              <BulkBar
                selected={selected}
                data={data}
                busy={busy}
                setSelected={setSelected}
                onAction={runSelectedAction}
              />
              <AdminList
                data={data}
                selected={selected}
                setSelected={setSelected}
                onToggleHidden={runSingleHiddenAction}
                onDelete={runSingleDeleteAction}
                onEdit={(item) => setEditingId(item.messageId)}
                updateParam={updateParam}
              />
            </section>
          )}
        </>
      )}
      {editingId !== null && (
        <EditModal
          messageId={editingId}
          hasGemini={Boolean(data?.capabilities?.gemini)}
          onClose={() => setEditingId(null)}
          onSaved={(updated) => {
            updateData((current) => current ? {
              ...current,
              items: current.items.map((it) => it.messageId === updated.messageId ? updated : it),
            } : current);
            setEditingId(null);
          }}
        />
      )}
    </main>
  );
}
