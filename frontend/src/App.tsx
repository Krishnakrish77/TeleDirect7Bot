import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, MouseEvent } from 'react';
import { deleteContinueEntry, dismissRecommendation, fetchRadio, fetchWatch, recordWatchHistory, setServerSyncEnabled, signOut } from './api';
import { syncContinueWatching } from './utils/continueWatching';
import { appUrl, parseRoute, useAppNavigation, useHubParams } from './navigation';
import { useAudioPlayer } from './hooks/audio';
import { useArtColor } from './hooks/artColor';
import { useSettings } from './utils/settings';
import { useAdmin, useAdminIptv, useDetail, useHub, useLikedSongs, useLiveTv, useMe, usePlaylistDetail, usePlaylists, useStats, useWatchlist, useWatchlistItems } from './hooks/data';
import { Header, PrimaryNav, ScrollToTop, SignInModal } from './components/layout';
import { FilterBar, FilterPage } from './components/filters';
import { HeroStage, ContinueWatching, RecommendationTeaser, ShelfRow, GridView, budgetHomeShelves } from './components/hub';
import { MiniPlayer, NowPlayingSheet } from './components/audioPlayer';
import { LoadingRows, ErrorPanel } from './components/common';
import { QueueDrawer } from './components/queueDrawer';
import { AmbientMode } from './components/ambientMode';
import { InstallPrompt } from './components/installPrompt';
import { AiRecFab } from './components/aiRecFab';
import { RequestTitleDialog } from './components/requestTitleDialog';
import type { BuddyChatContext, HubCard, HubFilters, RecommendationMeta, RequestTitle, WatchTrack } from './types';

// Refill the radio station once the playing track is within this many of the
// queue tail, so fresh tracks are ready before the current one ends.
const RADIO_REFILL_AHEAD = 3;

const loadDetailPage = () => import('./components/detail');
const loadWatchPage = () => import('./components/watch');
const loadWatchlistPage = () => import('./components/watchlistPage');
const loadRequestsPage = () => import('./components/requestsPage');
const loadLikedSongsPage = () => import('./components/likedSongsPage');
const loadAddToPlaylistSheet = () => import('./components/addToPlaylistSheet');
const loadPlaylistsPage = () => import('./components/playlistsPage');
const loadStatsPage = () => import('./components/statsPage');
const loadSettingsPage = () => import('./components/settingsPage');
const loadAdminPage = () => import('./components/adminPage');
const loadAdminDashboard = () => import('./components/adminDashboard');
const loadAdminTrendingGaps = () => import('./components/adminTrendingGaps');
const loadAdminIptvPage = () => import('./components/adminIptvPage');
const loadAdminRequestsPage = () => import('./components/adminRequestsPage');
const loadLiveTvPage = () => import('./components/liveTvPage');
const loadBooksPage = () => import('./components/booksPage');
const loadPhotosPage = () => import('./components/photos');

const DetailPage = lazy(() => loadDetailPage().then((module) => ({ default: module.DetailPage })));
const WatchPage = lazy(() => loadWatchPage().then((module) => ({ default: module.WatchPage })));
const WatchlistPage = lazy(() => loadWatchlistPage().then((module) => ({ default: module.WatchlistPage })));
const RequestsPage = lazy(() => loadRequestsPage().then((module) => ({ default: module.RequestsPage })));
const LikedSongsPage = lazy(() => loadLikedSongsPage().then((module) => ({ default: module.LikedSongsPage })));
const AddToPlaylistSheet = lazy(() => loadAddToPlaylistSheet().then((module) => ({ default: module.AddToPlaylistSheet })));
const PlaylistDetailPage = lazy(() => loadPlaylistsPage().then((module) => ({ default: module.PlaylistDetailPage })));
const PlaylistsPage = lazy(() => loadPlaylistsPage().then((module) => ({ default: module.PlaylistsPage })));
const StatsPage = lazy(() => loadStatsPage().then((module) => ({ default: module.StatsPage })));
const SettingsPage = lazy(() => loadSettingsPage().then((module) => ({ default: module.SettingsPage })));
const AdminFrame = lazy(() => loadAdminPage().then((module) => ({ default: module.AdminFrame })));
const AdminPage = lazy(() => loadAdminPage().then((module) => ({ default: module.AdminPage })));
const AdminDashboard = lazy(() => loadAdminDashboard().then((module) => ({ default: module.AdminDashboard })));
const AdminTrendingGaps = lazy(() => loadAdminTrendingGaps().then((module) => ({ default: module.AdminTrendingGaps })));
const AdminIptvPage = lazy(() => loadAdminIptvPage().then((module) => ({ default: module.AdminIptvPage })));
const AdminRequestsPage = lazy(() => loadAdminRequestsPage().then((module) => ({ default: module.AdminRequestsPage })));
const LiveTvPage = lazy(() => loadLiveTvPage().then((module) => ({ default: module.LiveTvPage })));
const BooksPage = lazy(() => loadBooksPage().then((module) => ({ default: module.BooksPage })));
const PhotosPage = lazy(() => loadPhotosPage().then((module) => ({ default: module.PhotosPage })));

const preloadedRouteChunks = new Set<string>();

function preloadAppRoute(pathname: string) {
  const route = parseRoute(pathname);
  const key = route.kind;
  if (preloadedRouteChunks.has(key)) return;
  preloadedRouteChunks.add(key);

  switch (route.kind) {
    case 'detail':
      void loadDetailPage();
      break;
    case 'watch':
      void loadWatchPage();
      break;
    case 'watchlist':
      void loadWatchlistPage();
      break;
    case 'requests':
      void loadRequestsPage();
      break;
    case 'liked-songs':
      void loadLikedSongsPage();
      break;
    case 'playlists':
    case 'playlist':
      void loadPlaylistsPage();
      break;
    case 'stats':
      void loadStatsPage();
      break;
    case 'settings':
      void loadSettingsPage();
      break;
    case 'live-tv':
      void loadLiveTvPage();
      break;
    case 'books':
      void loadBooksPage();
      break;
    case 'photos':
      void loadPhotosPage();
      break;
    case 'admin':
      void loadAdminPage();
      break;
    case 'admin-dashboard':
      void loadAdminPage();
      void loadAdminDashboard();
      break;
    case 'admin-trending':
      void loadAdminPage();
      void loadAdminTrendingGaps();
      break;
    case 'admin-iptv':
      void loadAdminPage();
      void loadAdminIptvPage();
      break;
    case 'admin-requests':
      void loadAdminPage();
      void loadAdminRequestsPage();
      break;
    default:
      break;
  }
}

const DEFAULT_FILTERS: HubFilters = {
  years: [],
  qualities: [],
  genres: [],
  tags: [],
  sortOptions: [
    { value: 'newest', label: 'Newest' },
    { value: 'oldest', label: 'Oldest' },
    { value: 'title_az', label: 'Title A-Z' },
    { value: 'title_za', label: 'Title Z-A' },
    { value: 'largest', label: 'Largest' },
  ],
  views: [
    { value: '', label: 'All' },
    { value: 'movies', label: 'Movies' },
    { value: 'series', label: 'Series' },
    { value: 'music', label: 'Music' },
  ],
};

function RouteFallback() {
  return (
    <main className="hub-main route-fallback">
      <LoadingRows variant="detail" />
    </main>
  );
}

function App() {
  const { location, navigate, onLinkClick } = useAppNavigation();
  const route = parseRoute(location.pathname);
  const isHubRoute = route.kind === 'hub';
  const isFilterRoute = route.kind === 'filters';
  const { params, update } = useHubParams(location.key, navigate);
  const { data, loading, error } = useHub(params, isHubRoute || isFilterRoute);
  const detail = useDetail(route, location.search);
  const { me, reload } = useMe();
  const user = me?.user ?? null;
  // Gate all server-side progress writes (continue-watching, history) on auth
  // so anonymous playback doesn't 401 every 30s — local td:cw still persists.
  useEffect(() => {
    setServerSyncEnabled(Boolean(user));
  }, [user]);
  // Multi-device continue-watching: two-way sync on sign-in (robust login merge,
  // not shelf-dependent) and whenever the tab regains focus (eventual freshness
  // that feeds both video and audio resume from the merged local td:cw).
  useEffect(() => {
    if (!user) return undefined;
    void syncContinueWatching();
    const onFocus = () => { if (document.visibilityState === 'visible') void syncContinueWatching(); };
    document.addEventListener('visibilitychange', onFocus);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('focus', onFocus);
    };
  }, [user]);
  const { saved, toggle, remove: removeSaved } = useWatchlist(user);
  const watchlistPage = useWatchlistItems(user, route.kind === 'watchlist');
  const likedSongs = useLikedSongs(user, route.kind === 'liked-songs');
  const playlistsPage = usePlaylists(user, route.kind === 'playlists');
  const playlistDetail = usePlaylistDetail(user, route.kind === 'playlist' ? route.playlistId : '', route.kind === 'playlist');
  const liveTv = useLiveTv(route.kind === 'live-tv');
  const statsPage = useStats(user, route.kind === 'stats');
  const adminPage = useAdmin(user, route.kind === 'admin', location.search);
  const adminIptv = useAdminIptv(user, route.kind === 'admin-iptv');
  const audio = useAudioPlayer();
  const audioRef = useRef(audio);
  audioRef.current = audio;

  const [signInOpen, setSignInOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [queueOpen, setQueueOpen] = useState(false);
  const [playlistTrack, setPlaylistTrack] = useState<WatchTrack | null>(null);
  const [requestOpen, setRequestOpen] = useState(false);
  const [requestSeed, setRequestSeed] = useState<RequestTitle | null>(null);
  const [query, setQuery] = useState(params.q);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => setQuery(params.q), [params.q]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName) || target.isContentEditable)) return;
      if (event.key === '/' || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      // Audio shortcuts — skipped when the video player shell is in the DOM (it owns these keys)
      const a = audioRef.current;
      if (!a.player.track || document.querySelector('.video-shell')) return;
      if (event.key === ' ' || event.key.toLowerCase() === 'k') {
        event.preventDefault();
        a.togglePlayback();
      } else if (event.key === 'ArrowLeft' && event.shiftKey) {
        event.preventDefault();
        a.playRelative(-1);
      } else if (event.key === 'ArrowRight' && event.shiftKey) {
        event.preventDefault();
        a.playRelative(1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        a.seek(Math.max(0, a.player.currentTime - 10));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        a.seek(a.player.currentTime + 10);
      } else if (event.key.toLowerCase() === 'm') {
        event.preventDefault();
        a.toggleMute();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const requireAuth = useCallback(() => setSignInOpen(true), []);
  const onMarkWatched = useCallback((keys: string[], title: string) => {
    const uniqueKeys = [...new Set(keys.filter(Boolean))];
    uniqueKeys.forEach((key) => {
      void deleteContinueEntry(key).catch(() => undefined);
    });
    if (user) {
      void Promise.allSettled(uniqueKeys.map((key) => recordWatchHistory(key, title)));
    }
  }, [user]);
  const onToggleSaved = useCallback((card: HubCard) => {
    if (!user) {
      requireAuth();
      return;
    }
    void toggle(card.likeId ?? card.itemId);
  }, [requireAuth, toggle, user]);
  const onRemoveFromWatchlistPage = useCallback((card: HubCard) => {
    if (!user) {
      requireAuth();
      return;
    }
    watchlistPage.removeItem(card.itemId);
    void removeSaved(card.itemId);
  }, [removeSaved, requireAuth, user, watchlistPage]);
  const onMarkWatchlistWatched = useCallback(async (card: HubCard) => {
    if (!user) {
      requireAuth();
      return;
    }
    await watchlistPage.markItemWatched(card.itemId);
  }, [requireAuth, user, watchlistPage]);
  const onDismissRecommendation = useCallback((meta: RecommendationMeta) => {
    if (!user) {
      requireAuth();
      return;
    }
    void dismissRecommendation(meta.tmdbId, meta.kind);
  }, [requireAuth, user]);
  const onAddToPlaylist = useCallback((track: WatchTrack) => {
    if (!user) {
      requireAuth();
      return;
    }
    setPlaylistTrack(track);
  }, [requireAuth, user]);

  // Radio: seed a station from a track or artist, then keep it topped up.
  const radioSeedRef = useRef<{ track?: string; artist?: string } | null>(null);
  const radioBusyRef = useRef(false);
  const radioDryRef = useRef(false);

  // Inline playback from the music grid: resolve the card's track (and album
  // queue) via the watch API, then hand it straight to the player.
  const playCardFromGrid = useCallback(async (card: HubCard) => {
    if (!card.playHref) return;
    const key = card.playHref.replace(/^\/play\//, '');
    try {
      const data = await fetchWatch(key);
      const item = data.item;
      const isTrack = data.mediaKind === 'audio'
        && item.type === 'track'
        && 'streamHref' in item
        && 'key' in item;
      if (!isTrack) return;
      const track = item as WatchTrack;
      const queue = data.albumTracks?.length ? data.albumTracks : [track];
      audioRef.current.playTrack(track, queue);
    } catch {
      // Playback is best-effort from the grid; the card's own click path
      // (full watch page) remains the fallback. Surface nothing inline.
    }
  }, []);

  const startRadio = useCallback(async (seed: { track?: string; artist?: string }) => {
    try {
      const { tracks } = await fetchRadio(seed);
      if (!tracks.length) return;
      radioSeedRef.current = seed;
      radioBusyRef.current = false;
      radioDryRef.current = false;
      audioRef.current.playRadio(tracks[0], tracks);
    } catch (_) {
      // Radio is best-effort — a failed seed just doesn't start a station.
    }
  }, []);
  // Autoplay toggle on the current queue (from the queue drawer): arm/disarm
  // endless refill seeded from whatever is playing now.
  const toggleAutoplay = useCallback(() => {
    const a = audioRef.current;
    if (a.radioActive) {
      a.stopRadio();
      radioSeedRef.current = null;
      return;
    }
    const current = a.player.track;
    if (!current) return;
    radioSeedRef.current = { track: current.key };
    radioBusyRef.current = false;
    radioDryRef.current = false;
    a.armRadio();
  }, []);
  const radioActive = audio.radioActive;
  const radioIndex = audio.player.queueIndex;
  const radioLength = audio.player.queue.length;
  useEffect(() => {
    if (!radioActive || radioBusyRef.current || radioDryRef.current) return;
    if (!radioSeedRef.current) return;
    if (radioIndex < radioLength - RADIO_REFILL_AHEAD) return;
    radioBusyRef.current = true;
    const seed = radioSeedRef.current;
    const exclude = audioRef.current.player.queue.map((track) => track.key);
    fetchRadio({ ...seed, exclude })
      .then(({ tracks }) => {
        if (tracks.length) audioRef.current.appendToQueue(tracks);
        else radioDryRef.current = true; // station exhausted — stop retrying
      })
      .catch(() => undefined)
      .finally(() => { radioBusyRef.current = false; });
  }, [radioActive, radioIndex, radioLength]);

  const activeView = params.view || '';
  const activeSection = route.kind === 'watchlist'
    ? 'watchlist'
    : route.kind === 'liked-songs'
      ? 'liked-songs'
      : route.kind === 'live-tv'
        ? 'live-tv'
        : route.kind === 'books'
          ? 'books'
        : route.kind === 'photos'
          ? 'photos'
        : route.kind === 'playlists' || route.kind === 'playlist'
          ? 'playlists'
          : route.kind === 'stats'
            ? 'stats'
        : isHubRoute
          ? (activeView === 'movies' || activeView === 'series' || activeView === 'music' ? activeView : 'home')
          : '';
  const activeFilters = Boolean(params.q || params.tag || params.quality || params.genre || params.year || params.view);
  const expectedHubMode = activeFilters ? 'grid' : 'shelves';
  const canRenderHubData = data?.mode === expectedHubMode;
  const currentHubData = data;
  // Ambience picks its colour from the audio track art when music is playing,
  // otherwise from the hero backdrop so the page glows in the featured title.
  const ambienceOn = useSettings().ambience;
  const ambienceSource = audio.player.track?.posterUrl || audio.player.track?.thumbUrl
    || (ambienceOn && currentHubData?.mode === 'shelves' && !activeFilters
      ? currentHubData.heroes[0]?.backdropUrl || null
      : null);
  const artColor = useArtColor(ambienceOn ? ambienceSource : null);

  useEffect(() => {
    const root = document.documentElement;
    if (artColor) {
      root.style.setProperty('--art-r', String(artColor[0]));
      root.style.setProperty('--art-g', String(artColor[1]));
      root.style.setProperty('--art-b', String(artColor[2]));
    } else {
      root.style.removeProperty('--art-r');
      root.style.removeProperty('--art-g');
      root.style.removeProperty('--art-b');
    }
  }, [artColor]);
  const sortedHomeShelves = useMemo(
    () => currentHubData?.mode === 'shelves' ? budgetHomeShelves(currentHubData.shelves, currentHubData.homeShelfLimit) : [],
    [currentHubData],
  );
  const hubLoading = loading && !canRenderHubData;
  const filters = data?.filters ?? DEFAULT_FILTERS;
  const watchKey = route.kind === 'watch' ? route.key : '';
  // The page the user is on anchors CouchMate: opening the FAB chats about
  // that page's title. The server re-derives watch state; only the
  // reference is passed.
  const pageBuddyContext: BuddyChatContext | undefined = (() => {
    if (route.kind === 'detail' && detail.data) {
      const d = detail.data;
      if (d.kind === 'movie' || d.kind === 'series') {
        return {
          itemId: `${d.kind}:${d.key}`,
          title: d.title,
          kind: d.kind === 'series' ? 'tv' : 'movie',
          ...(d.kind === 'series' ? { seriesTitle: d.title } : {}),
        };
      }
      if (d.kind === 'album') {
        return { itemId: `album:${d.key}`, title: d.title, kind: 'tv' };
      }
      if (d.kind === 'artist') {
        return { itemId: `artist:${d.key}`, title: d.title, kind: 'tv' };
      }
      if (d.kind === 'person') {
        return { itemId: `person:${d.key}`, title: d.title, kind: 'tv' };
      }
    }
    // The player: anchor to the exact item being played.
    if (route.kind === 'watch' && watchKey) {
      return { itemId: `watch:${watchKey}` };
    }
    // Books page with a deep link: /books?book=<messageId>.
    if (route.kind === 'books') {
      const bookId = new URLSearchParams(location.search).get('book');
      if (bookId && /^\d+$/.test(bookId)) return { itemId: `book:${bookId}` };
    }
    return undefined;
  })();
  const shellClass = [
    'app-shell',
    audio.player.track ? 'has-player' : '',
    route.kind === 'watch' ? 'watch-route' : '',
    route.kind === 'photos' ? 'photos-route' : '',
  ].filter(Boolean).join(' ');
  const onSearchSubmit = useCallback(() => {
    const nextQuery = query.trim();
    const nextParams = { ...params, q: nextQuery, offset: 0 };
    setQuery(nextQuery);
    navigate(appUrl(nextParams));
  }, [navigate, params, query]);

  const onSearchClear = useCallback(() => {
    setQuery('');
    if (!params.q) return;
    const nextParams = { ...params, q: '', offset: 0 };
    navigate(appUrl(nextParams, isFilterRoute ? '/filters' : ''), true);
  }, [isFilterRoute, navigate, params]);

  const onRoutePreload = useCallback((event: MouseEvent<HTMLDivElement> | FocusEvent<HTMLDivElement>) => {
    const target = event.target as Element | null;
    const anchor = target?.closest<HTMLAnchorElement>('a[href]');
    if (!anchor) return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin) return;
    preloadAppRoute(url.pathname);
  }, []);

  return (
    <div className={shellClass} onClick={onLinkClick} onMouseOver={onRoutePreload} onFocusCapture={onRoutePreload}>
      <Header
        me={me}
        user={user}
        query={query}
        setQuery={setQuery}
        searchRef={searchRef}
        accountOpen={accountOpen}
        setAccountOpen={setAccountOpen}
        onSearchSubmit={onSearchSubmit}
        onSearchClear={onSearchClear}
        onSuggestionNavigate={navigate}
        onRequestTitle={() => {
          setRequestSeed(null);
          setRequestOpen(true);
        }}
        onSignIn={() => setSignInOpen(true)}
        onSignOut={async () => {
          try {
            await signOut();
          } finally {
            sessionStorage.removeItem('td:auth');
            reload();
          }
        }}
      />
      <PrimaryNav
        user={user}
        activeView={activeView}
        activeSection={activeSection}
      />
      <InstallPrompt enabled={Boolean(user)} />
      <AmbientMode />

      <Suspense fallback={<RouteFallback />}>
        {isHubRoute ? (
          <main className="hub-main">
            {currentHubData?.mode === 'shelves' && !activeFilters && currentHubData.heroes.length > 0 && (
              <HeroStage heroes={currentHubData.heroes} />
            )}

            <div className="hub-toolbar">
              {currentHubData?.mode === 'grid' && (
                <FilterBar
                  filters={filters}
                  catalogueSize={data?.catalogueSize ?? 0}
                  params={params}
                  query={params.q}
                  setQuery={setQuery}
                  update={update}
                />
              )}
            </div>

            {currentHubData?.mode === 'shelves' && !activeFilters && (
              <ContinueWatching serverSyncEnabled={Boolean(user)} />
            )}

            {currentHubData?.mode === 'shelves' && !activeFilters && me !== null && !user && (
              <RecommendationTeaser onSignIn={requireAuth} />
            )}

            {hubLoading && <LoadingRows />}
            {error && <ErrorPanel message={error} />}

            {!hubLoading && !error && currentHubData?.mode === 'shelves' && !activeFilters && (
              <div className="shelf-stack">
                {sortedHomeShelves.map((shelf) => (
                  <ShelfRow
                    key={shelf.name}
                    shelf={shelf}
                    saved={saved}
                    onToggleSaved={onToggleSaved}
                    onDismiss={onDismissRecommendation}
                  />
                ))}
              </div>
            )}

            {!hubLoading && !error && currentHubData?.mode === 'grid' && (
              <GridView
                data={currentHubData}
                saved={saved}
                params={params}
                update={update}
                onToggleSaved={onToggleSaved}
                onPlayCard={playCardFromGrid}
                loading={loading}
              />
            )}
          </main>
        ) : isFilterRoute ? (
          <FilterPage
            filters={filters}
            catalogueSize={data?.catalogueSize ?? 0}
            params={params}
            query={params.q}
            setQuery={setQuery}
            navigate={navigate}
          />
        ) : route.kind === 'detail' ? (
          <DetailPage
            route={route}
            data={detail.data}
            loading={detail.loading}
            error={detail.error}
            user={user}
            saved={saved}
            onToggleSaved={(itemId) => {
              if (!user) {
                requireAuth();
                return;
              }
              void toggle(itemId);
            }}
            navigate={navigate}
            playTrack={audio.playTrack}
            togglePlayback={audio.togglePlayback}
            addToQueue={audio.addToQueue}
            shuffleQueue={audio.shuffleQueue}
            startRadio={startRadio}
            player={audio.player}
            onAddToPlaylist={onAddToPlaylist}
            onMarkWatched={onMarkWatched}
            canDownload={Boolean(user)}
          />
        ) : route.kind === 'watchlist' ? (
          <WatchlistPage
            user={user}
            data={watchlistPage.data}
            loading={watchlistPage.loading}
            error={watchlistPage.error}
            onToggleSaved={onRemoveFromWatchlistPage}
            onMarkWatched={onMarkWatchlistWatched}
            onSignIn={() => setSignInOpen(true)}
          />
        ) : route.kind === 'requests' ? (
          <RequestsPage user={user} />
        ) : route.kind === 'liked-songs' ? (
          <LikedSongsPage
            user={user}
            data={likedSongs.data}
            loading={likedSongs.loading}
            error={likedSongs.error}
            onToggleSaved={(card) => {
              if (!user) { requireAuth(); return; }
              likedSongs.removeItem(card.itemId);
              void removeSaved(card.itemId);
            }}
            onSignIn={() => setSignInOpen(true)}
          />
        ) : route.kind === 'playlists' ? (
          <PlaylistsPage
            user={user}
            data={playlistsPage.data}
            loading={playlistsPage.loading}
            error={playlistsPage.error}
            navigate={navigate}
            onSignIn={() => setSignInOpen(true)}
          />
        ) : route.kind === 'playlist' ? (
          <PlaylistDetailPage
            user={user}
            data={playlistDetail.data}
            loading={playlistDetail.loading}
            error={playlistDetail.error}
            setData={playlistDetail.setData}
            navigate={navigate}
            onSignIn={() => setSignInOpen(true)}
            player={audio.player}
            playTrack={audio.playTrack}
            togglePlayback={audio.togglePlayback}
            addToQueue={audio.addToQueue}
            shuffleQueue={audio.shuffleQueue}
            onAddToPlaylist={onAddToPlaylist}
          />
        ) : route.kind === 'stats' ? (
          <StatsPage
            user={user}
            data={statsPage.data}
            loading={statsPage.loading}
            error={statsPage.error}
            onSignIn={() => setSignInOpen(true)}
          />
        ) : route.kind === 'settings' ? (
          <SettingsPage />
        ) : route.kind === 'live-tv' ? (
          <LiveTvPage
            data={liveTv.data}
            loading={liveTv.loading}
            error={liveTv.error}
          />
        ) : route.kind === 'books' ? (
          <BooksPage user={user} />
        ) : route.kind === 'photos' ? (
          <PhotosPage user={user} onSignIn={() => setSignInOpen(true)} />
        ) : route.kind === 'admin-dashboard' ? (
          <AdminFrame routeKind={route.kind} locationSearch={location.search}>
            <AdminDashboard user={user} onSignIn={() => setSignInOpen(true)} />
          </AdminFrame>
        ) : route.kind === 'admin-trending' ? (
          <AdminFrame routeKind={route.kind} locationSearch={location.search}>
            <AdminTrendingGaps user={user} onSignIn={() => setSignInOpen(true)} />
          </AdminFrame>
        ) : route.kind === 'admin-requests' ? (
          <AdminFrame routeKind={route.kind} locationSearch={location.search}>
            <AdminRequestsPage user={user} onSignIn={() => setSignInOpen(true)} />
          </AdminFrame>
        ) : route.kind === 'admin-iptv' ? (
          <AdminFrame routeKind={route.kind} locationSearch={location.search}>
            <AdminIptvPage
              user={user}
              data={adminIptv.data}
              loading={adminIptv.loading}
              error={adminIptv.error}
              onSignIn={() => setSignInOpen(true)}
              reload={adminIptv.reload}
              setData={adminIptv.setData}
            />
          </AdminFrame>
        ) : route.kind === 'admin' ? (
          <AdminFrame routeKind={route.kind} locationSearch={location.search}>
            <AdminPage
              user={user}
              data={adminPage.data}
              loading={adminPage.loading}
              error={adminPage.error}
              locationSearch={location.search}
              navigate={navigate}
              onSignIn={() => setSignInOpen(true)}
              reload={adminPage.reload}
              updateData={adminPage.updateData}
            />
          </AdminFrame>
        ) : (
          <WatchPage
            watchKey={watchKey}
            audio={audio}
            onOpenQueue={() => setQueueOpen(true)}
            onAddToPlaylist={onAddToPlaylist}
            savedIds={saved}
            onToggleSaved={(itemId) => {
              if (!user) { requireAuth(); return; }
              void toggle(itemId);
            }}
            serverSyncEnabled={Boolean(user)}
            canDownload={Boolean(user)}
            navigate={navigate}
          />
        )}
      </Suspense>

      <SignInModal
        open={signInOpen}
        botUsername={me?.botUsername || ''}
        onClose={() => setSignInOpen(false)}
      />
      <RequestTitleDialog
        open={requestOpen}
        onOpenChange={setRequestOpen}
        seed={requestSeed}
        signedIn={Boolean(user)}
      />
      <audio ref={audio.audioRef} preload="metadata" />
      <audio ref={audio.bufferRef} preload="none" />
      <MiniPlayer
        player={audio.player}
        playRelative={audio.playRelative}
        playQueueIndex={audio.playQueueIndex}
        togglePlayback={audio.togglePlayback}
        seek={audio.seek}
        onExpand={() => setNowPlayingOpen(true)}
        onOpenQueue={() => setQueueOpen(true)}
        onDismiss={audio.dismissPlayer}
      />
      <NowPlayingSheet
        open={nowPlayingOpen}
        player={audio.player}
        playRelative={audio.playRelative}
        togglePlayback={audio.togglePlayback}
        seek={audio.seek}
        cycleRepeatMode={audio.cycleRepeatMode}
        setVolume={audio.setVolume}
        toggleMute={audio.toggleMute}
        confirmNext={audio.confirmNext}
        cancelNext={audio.cancelNext}
        shuffleUpNext={audio.shuffleUpNext}
        onClose={() => setNowPlayingOpen(false)}
        onOpenQueue={() => setQueueOpen(true)}
      />
      <QueueDrawer
        open={queueOpen}
        player={audio.player}
        playQueueIndex={audio.playQueueIndex}
        togglePlayback={audio.togglePlayback}
        moveQueueItemToNext={audio.moveQueueItemToNext}
        removeFromQueue={audio.removeFromQueue}
        clearQueue={audio.clearQueue}
        moveQueueItem={audio.moveQueueItem}
        autoplayActive={audio.radioActive}
        onToggleAutoplay={toggleAutoplay}
        onClose={() => setQueueOpen(false)}
      />
      {playlistTrack && (
        <Suspense fallback={null}>
          <AddToPlaylistSheet
            open={Boolean(playlistTrack)}
            track={playlistTrack}
            user={user}
            onClose={() => setPlaylistTrack(null)}
            onSignIn={() => setSignInOpen(true)}
          />
        </Suspense>
      )}
      {user && me?.gemini && <AiRecFab buddyEnabled={me?.buddy === true} buddyContext={pageBuddyContext} saved={saved} onToggleSaved={onToggleSaved} onRequestTitle={(title) => { setRequestSeed(title); setRequestOpen(true); }} onPlayMix={(tracks) => {
        if (tracks[0]) audio.playTrack(tracks[0], tracks);
      }} onShuffleMix={(tracks) => audio.shuffleQueue(tracks)} />}
      <ScrollToTop />
    </div>
  );
}


export default App;
