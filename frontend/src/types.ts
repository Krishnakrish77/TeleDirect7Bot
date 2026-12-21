export type HubMode = 'shelves' | 'grid';
export type ViewValue = '' | 'list' | 'movies' | 'series' | 'music';

export interface HubParams {
  q: string;
  tag: string;
  quality: string;
  genre: string;
  year: number | null;
  sort: string;
  view: ViewValue;
  offset: number;
  limit: number;
}

export interface FilterOption {
  value: string;
  label: string;
}

export interface TagOption {
  name: string;
  count: number;
}

export interface HubFilters {
  years: number[];
  qualities: string[];
  genres: string[];
  tags: TagOption[];
  sortOptions: FilterOption[];
  views: FilterOption[];
}

export type CardType = 'item' | 'track' | 'series' | 'movie' | 'album' | 'hero';
export type CardAspect = 'poster' | 'square';

export interface ExternalRating {
  provider: string;
  value: number;
  label: string;
  count: number;
}

export interface HubCard {
  type: CardType;
  itemId: string;
  /** Like/watch identity — the work (movie/episode), not one uploaded variant. */
  likeId?: string;
  messageId?: number;
  secureHash?: string;
  title: string;
  subtitle: string;
  year: number | null;
  mediaKind: string;
  posterUrl: string;
  posterSrcSet?: string;
  thumbUrl: string;
  backdropUrl: string;
  duration: number;
  durationLabel: string;
  fileSize: number;
  fileSizeLabel: string;
  quality: string;
  sourceType: string;
  genres: string[];
  tags: string[];
  overview: string;
  tmdbId?: number | null;
  tmdbKind?: 'movie' | 'tv' | '';
  imdbId?: string;
  imdbHref?: string;
  externalRating?: ExternalRating | null;
  ratingCounts?: RatingCounts | null;
  artist: string;
  albumTitle: string;
  trailerKey: string;
  href: string;
  playHref?: string;
  detailsHref?: string;
  streamHref: string;
  watchKey: string;
  progressPct?: number;
  eyebrow: string;
  badge: string;
  aspect: CardAspect;
  variantCount?: number;
  episodeCount?: number;
  seasonCount?: number;
  trackCount?: number;
  watched?: boolean;
  /** Server-derived watchlist state; distinct from a local video completion key. */
  currentlyWatching?: boolean;
  recMeta?: RecommendationMeta | null;
  recReason?: string;
  newEpisode?: {
    label: string;
    title: string;
    playHref: string;
    watchKey: string;
  };
}

export interface RecommendationMeta {
  tmdbId: number;
  kind: 'movie' | 'tv';
}

export interface HeroItem extends HubCard {
  detailsHref: string;
  playHref: string;
  meta: string[];
}

export interface Shelf {
  name: string;
  href: string | null;
  total: number;
  items: HubCard[];
  dismissable?: boolean;
  recMeta?: Array<RecommendationMeta | null>;
}

export interface HubResponse {
  mode: HubMode;
  params: HubParams;
  filters: HubFilters;
  catalogueSize: number;
  heroes: HeroItem[];
  shelves: Shelf[];
  homeShelfLimit?: number;
  items: HubCard[];
  total: number;
  nextOffset: number | null;
  nextHref: string | null;
  emptyText: string;
}

export interface BookItem {
  id: string;
  title: string;
  fileName: string;
  format: string;
  fileSize: number;
  fileSizeLabel: string;
  description: string;
  authors: string[];
  coverUrl: string;
  publisher: string;
  language: string;
  pageCount: number;
  subjects: string[];
  collection?: string;
  collectionOrder?: number | null;
  readUrl: string;
  downloadUrl: string;
}

export interface BooksResponse {
  items: BookItem[];
  total?: number;
  nextOffset?: number | null;
}

export interface BookProgress {
  locator: string;
  progress: number;
  t: number;
}

export interface BookMetadataCandidate {
  key: string;
  source?: string;
  title: string;
  authors: string[];
  year: number | null;
  coverId: number;
  coverUrl?: string;
  isbn: string;
  publisher: string;
  language: string;
  pageCount: number;
  description: string;
  subjects: string[];
}

export type BookProgressMap = Record<string, BookProgress>;
export interface BookBookmark { locator: string; label: string; progress: number; t: number; }
export interface BookNote { text: string; progress: number; t: number; }
export interface BookReaderData { bookmarks: BookBookmark[]; notes: BookNote[]; t?: number; }

export interface IptvChannel {
  id: string;
  name: string;
  streamUrl: string;
  logoUrl: string;
  category: string;
  tvgId?: string;
  tvgName?: string;
  duration?: string;
  attrs?: Record<string, string>;
  extras?: string[];
  streamHeaders?: Record<string, string>;
  enabled: boolean;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface IptvChannelPayload {
  id?: string;
  name: string;
  streamUrl: string;
  logoUrl: string;
  category: string;
  enabled: boolean;
  sortOrder: number;
  tvgId?: string;
  tvgName?: string;
  duration?: string;
  attrs?: Record<string, string>;
  extras?: string[];
  streamHeaders?: Record<string, string>;
}

export interface LiveTvResponse {
  channels: IptvChannel[];
}

export type IptvHealthStatus = 'ok' | 'down' | 'unknown';

export interface LiveTvHealthResponse {
  statuses: Record<string, IptvHealthStatus>;
}

export interface AdminIptvResponse {
  channels: IptvChannel[];
  mongoAvailable?: boolean;
  parsed?: number;
  imported?: number;
  skipped?: number;
  sourceUrl?: string;
}

export interface AdminIptvActionResponse extends AdminIptvResponse {
  ok: boolean;
  channel?: IptvChannel;
  error?: string;
}

export interface IptvHealthSweepStatus {
  running: boolean;
  mode?: 'disable' | 'delete';
  attempts?: number;
  total?: number;
  processed?: number;
  affected?: Array<{ id: string; name: string; action: 'disabled' | 'deleted' }>;
  startedAt?: number | null;
  finishedAt?: number | null;
  error?: string;
}

export interface WatchTrack {
  key: string;
  itemId: string;
  likeId?: string;
  type: 'track';
  messageId: number;
  secureHash: string;
  title: string;
  year: number | null;
  mediaKind: string;
  posterUrl: string;
  thumbUrl: string;
  backdropUrl: string;
  duration: number;
  durationLabel: string;
  fileSize: number;
  fileSizeLabel: string;
  quality: string;
  sourceType: string;
  genres: string[];
  tags: string[];
  overview: string;
  artist: string;
  albumTitle: string;
  href: string;
  streamHref: string;
  downloadHref?: string;
  watchKey: string;
  trackNumber: number | null;
  format: string;
  qualityLabel: string;
  appHref: string;
  classicHref: string;
  albumHref: string;
  artistHref?: string;
}

export type AiMixDiscovery = 'familiar' | 'balanced' | 'discover';

export interface AiMixResponse {
  title: string;
  description: string;
  prompt: string;
  discovery: AiMixDiscovery;
  tracks: WatchTrack[];
  generated: boolean;
}

export interface PersonLink {
  name: string;
  href: string;
}

export interface VideoChoice extends HubCard {
  key: string;
  label: string;
  playHref: string;
  appHref: string;
  classicHref: string;
  downloadHref?: string;
  episodeLabel?: string;
  episodeOverview?: string;
  episodeStillUrl?: string;
  firstAired?: string;
}

/** Lean descriptor for another upload of the same movie/episode. */
export interface QualityVariant {
  key: string;
  label: string;
  sizeLabel: string;
  playHref: string;
  appHref: string;
}

export interface SubtitleTrack {
  id: string;
  url: string;
  language: string;
  label: string;
  codec: string;
  kind: string;
}

export interface SubtitleSearchResult {
  id: string;
  format: string;
  language: string;
  label: string;
  release: string;
  fileName: string;
  hearingImpaired: boolean;
  source: string;
}

export interface AudioTrackOption {
  index: number;
  language: string;
  label: string;
  codec: string;
}

export interface VideoChapter {
  start: number;
  title: string;
}

export interface WatchVideo {
  key: string;
  itemId: string;
  likeId?: string;
  messageId?: number;
  secureHash?: string;
  type: 'video';
  title: string;
  subtitle: string;
  year: number | null;
  mediaKind: string;
  posterUrl: string;
  thumbUrl: string;
  backdropUrl: string;
  duration: number;
  durationLabel: string;
  fileSize: number;
  fileSizeLabel: string;
  quality: string;
  sourceType: string;
  genres: string[];
  tags: string[];
  overview: string;
  artist: string;
  albumTitle: string;
  href: string;
  streamHref: string;
  watchKey: string;
  episodeLabel: string;
  episodeTitle?: string;
  episodeOverview?: string;
  firstAired?: string;
  episodeStillUrl?: string;
  episodeExternalRating?: ExternalRating | null;
  classicHref: string;
  appHref: string;
  directSrc: string;
  hlsSrc: string;
  subtitleBase: string;
  audioTrackBase: string;
  absoluteStreamHref: string;
  downloadHref: string;
  vlcHref: string;
  vlcTrackingToken: string;
  knownUnplayable: boolean;
  preferHls: boolean;
  videoCodec: string;
  pixFmt: string;
  qualityVariants: QualityVariant[];
  episodeNavigator?: {
    title: string;
    seriesHref: string;
    currentSeason: string;
    seasons: Array<{
      key: string;
      label: string;
      entries: Array<{
        key: string;
        title: string;
        label: string;
        posterUrl: string;
        durationLabel: string;
        quality: string;
        playHref: string;
        current: boolean;
        watched?: boolean;
      }>;
    }>;
  } | null;
  nextEpisode?: {
    key: string;
    url: string;
    title: string;
    season: number | null;
    episode: number | null;
    playHref: string;
    classicHref: string;
    posterUrl: string;
  } | null;
  introStart: number;
  introEnd: number;
  recapStart: number;
  recapEnd: number;
  chapters: VideoChapter[];
  resumeKey: string;
  variantKey: string;
  metadata: {
    title: string;
    year: number | null;
    overview: string;
    posterUrl: string;
    thumbUrl: string;
    backdropUrl: string;
    genres: string[];
    director: string;
    directors: PersonLink[];
    cast: PersonLink[];
    imdbId: string;
    imdbHref: string;
    externalRating?: ExternalRating | null;
    trailerKey: string;
  };
}

export interface WatchResponse {
  mediaKind: string;
  classicHref?: string;
  item: WatchTrack | HubCard | WatchVideo;
  prev?: WatchTrack | null;
  next?: WatchTrack | null;
  albumTracks?: WatchTrack[];
}

export interface SmartPlaylistRule {
  field: string;
  op: string;
  value: unknown;
}

export interface PlaylistSummary {
  playlistId: string;
  name: string;
  trackCount: number;
  coverUrls: string[];
  createdAt: string;
  updatedAt: string;
  smart?: boolean;
}

export interface SmartPlaylistConfig {
  rules?: SmartPlaylistRules | null;
  sort?: string | null;
  limit?: number | null;
}

export type SmartPlaylistRules =
  | { all: SmartRuleNode[] }
  | { any: SmartRuleNode[] };

export type SmartRuleNode =
  | SmartPlaylistRules
  | { field: string; op: string; value: unknown };

export interface PlaylistsResponse {
  available: boolean;
  playlists: PlaylistSummary[];
  maxPlaylists: number;
  maxTracks: number;
}

export interface PlaylistDetailResponse extends PlaylistSummary, SmartPlaylistConfig {
  tracks: WatchTrack[];
  available: boolean;
  maxPlaylists: number;
  maxTracks: number;
}

export interface User {
  sub: number;
  name: string;
  username: string;
  photo: string;
  is_admin: boolean;
  exp: number;
}

export interface MeResponse {
  user: User | null;
  botUsername: string;
  gemini?: boolean;
  buddy?: boolean;
  app: {
    name: string;
    spaPath: string;
  };
}

export interface AiRecItem extends HubCard {
  recReason?: string;
  bucket?: 'comfort' | 'discovery';
}

export type RequestStatus = 'pending' | 'planned' | 'partial' | 'available' | 'declined' | 'cancelled';

export interface RequestTitle {
  tmdbId: number;
  kind: 'movie' | 'tv';
  title: string;
  year: number | null;
  overview: string;
  posterPath: string;
  posterUrl?: string;
  genres?: string[];
  runtimeMinutes?: number | null;
  tmdbRating?: number | null;
  tmdbUrl?: string;
  recReason?: string;
  seasons?: Array<{ number: number; name: string; episodeCount: number; airDate: string }>;
  inLibrary?: boolean;
  availableSeasons?: number[];
}

export interface MediaRequest extends RequestTitle {
  id: string;
  requestedSeasons: number[];
  availableSeasons: number[];
  status: RequestStatus;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface AdminMediaRequest extends MediaRequest {
  requestCount: number;
  states: RequestStatus[];
  inLibrary: boolean;
}

export interface AiRecResponse {
  items: AiRecItem[];
  externalItems?: RequestTitle[];
  message: string;
  assessment?: { title: string; verdict: 'likely' | 'maybe' | 'unlikely'; reason: string } | null;
  coldStart: boolean;
  cached?: boolean;
  recommendationMeta?: {
    origin: 'agent' | 'library' | 'fresh';
    cached: boolean;
    fallback: boolean;
    generatedAt: number;
  };
}

// ── Movie Buddy ───────────────────────────────────────────────────────────

export interface BuddyMessage {
  role: 'user' | 'buddy';
  text: string;
  t: number;
  /** Library cards the assistant surfaced with this reply (history-safe). */
  items?: BuddyCard[];
}

/** Server-derived spoiler-safe context echoed back with each buddy reply. */
export interface BuddyContextInfo {
  title: string;
  kind: 'movie' | 'tv';
  seriesTitle?: string;
  season?: number | null;
  episode: number | null;
  completed: boolean;
  cutoffLabel?: string;
  progress?: number | null;
}

export interface BuddyChatResponse {
  reply: string;
  context: BuddyContextInfo | null;
  /** Library titles the assistant surfaced with its tools, for card render. */
  items?: BuddyCard[] | null;
}

/**
 * Compact card for a library title the assistant recommends in chat. The
 * server builds these from its own catalogue — hrefs are real SPA routes.
 */
export interface BuddyCard {
  title: string;
  kind: 'movie' | 'series' | 'album' | 'audio' | 'book';
  href: string;
  posterUrl: string;
  year: number | null;
  overview: string;
  artist?: string;
}

/**
 * Opaque item reference the client passes to the buddy endpoints. The server
 * re-derives the real watch state; these fields are display hints only.
 * A bare reference ({ itemId } without title/kind) is enough — the server
 * resolves everything, including which episode you're on.
 */
export interface BuddyChatContext {
  itemId: string;
  messageId?: number;
  title?: string;
  kind?: 'movie' | 'tv';
  seriesTitle?: string;
  season?: number | null;
  episode?: number | null;
}

export interface Suggestion {
  title: string;
  year: number | null;
  kind: string;
  url: string;
  poster_path: string;
  secure_hash: string;
  message_id: number;
  media_kind?: string;
}

export interface ContinueEntry {
  key: string;
  pos: number;
  dur: number;
  t: number;
  title: string;
  startedAt?: number;
  deviceId?: string;
  deviceLabel?: string;
  variantKey?: string;
}

export type ContinueMap = Record<string, Omit<ContinueEntry, 'key'>>;

export interface RatingCounts {
  up: number;
  down: number;
}

export interface RatingResponse {
  rating: 'up' | 'down' | null;
  counts: RatingCounts;
}

export interface ContinueNextEpisode {
  key: string;
  episode_label: string;
  title: string;
  watch_url: string;
  thumb_url: string;
  poster_path: string;
}

export interface ContinueItem {
  key: string;
  canonical_key?: string;
  variant_key?: string;
  title: string;
  series_title: string;
  episode_label: string;
  year: number | null;
  poster_path: string;
  thumb_url: string;
  watch_url: string;
  kind: string;
  media_kind: string;
  next_episode: ContinueNextEpisode | null;
}

export interface WatchlistItem {
  item_id: string;
  url: string;
  title: string;
  year: number | null;
  poster: string;
  kind: string;
  subtitle: string;
  cw_pct?: number | null;
  watchStatus?: 'unwatched' | 'watching' | 'caught_up' | 'watched';
  watchedCount?: number;
  totalCount?: number;
}

export interface WatchlistPageResponse {
  items: WatchlistItem[];
  mongoAvailable: boolean;
}

export interface StatsTitle {
  title: string;
  poster: string;
  url: string;
  media_kind: string;
  year: number | string | null;
  is_series: boolean;
  count?: number;
}

export interface StatsDowBar {
  label: string;
  count: number;
  pct: number;
}

export interface StatsHeatmapCell {
  date: string;
  count: number;
  dow: number;
}

export interface StatsHistoryItem {
  title: string;
  poster: string;
  url: string;
  media_kind: string;
  year: number | string | null;
  watched_at: string;
}

export interface StatsResponse {
  total_seconds: number;
  video_seconds: number;
  audio_seconds: number;
  total_hours: number;
  total_mins: number;
  video_hours: number;
  video_mins: number;
  audio_hours: number;
  audio_mins: number;
  total_plays: number;
  total_titles: number;
  in_progress: number;
  has_activity: boolean;
  active_days: number;
  equiv_movies: number;
  equiv_flights: number;
  top_title: StatsTitle | null;
  top_title_label: string;
  most_replayed: StatsTitle[];
  top_genres: Array<[string, number]>;
  top_genre: string;
  top_director: [string, number] | null;
  top_artists: Array<[string, number]>;
  best_month: [string, number] | null;
  finished: number;
  started: number;
  n_video: number;
  n_audio: number;
  dow_bars: StatsDowBar[];
  best_day: string;
  tod_label: string;
  tod_emoji: string;
  timed_plays: number;
  completion: number;
  personality: string;
  heatmap: StatsHeatmapCell[];
  current_streak: number;
  longest_streak: number;
  recent_history: StatsHistoryItem[];
  decades: Array<{ label: string; count: number }>;
  rewatch_pct: number;
  rewatch_label: string;
  rewatched_titles: number;
  genres_explored: number;
  diversity_label: string;
  longest_binge: number;
  binge_sessions: number;
}

export interface AdminFilterOption {
  value: string;
  label: string;
}

export interface AdminItem {
  messageId: number;
  secureHash: string;
  watchKey: string;
  title: string;
  year: number | null;
  quality: string;
  sourceType: string;
  tags: string[];
  fileName: string;
  fileSize: number;
  fileSizeLabel: string;
  duration: number;
  description: string;
  hidden: boolean;
  duplicate: boolean;
  duplicateReason?: string;
  duplicateGroupSize?: number;
  duplicateExtra?: boolean;
  hasThumb: boolean;
  missingThumb: boolean;
  missingPoster: boolean;
  subtitleCount: number;
  subtitleProbePending: boolean;
  sidecars?: Array<{ binMessageId: number; language: string; label: string }>;
  mediaKind: string;
  seriesTitle: string;
  seriesKey: string;
  season: number | null;
  episode: number | null;
  episodeEnd: number | null;
  recapStart: number | null;
  recapEnd: number | null;
  tmdbId: number | null;
  tmdbKind: 'movie' | 'tv';
  imdbId: string;
  artist: string;
  albumTitle: string;
  trackNumber: number | null;
  bookAuthors?: string[];
  bookIsbn?: string;
  bookPublisher?: string;
  bookLanguage?: string;
  bookPageCount?: number;
  bookCoverUrl?: string;
  bookSourceKey?: string;
  bookSubjects?: string[];
  bookCollection?: string;
  bookCollectionOrder?: number | null;
  adminLocked: string[];
  posterUrl: string;
  watchHref: string;
  classicHref: string;
}

export interface AdminProgressState {
  running?: boolean;
  done?: number;
  scanned?: number;
  total?: number;
  indexed?: number;
  enriched?: number;
  updated?: number;
  failed?: number;
  started_at?: number;
  finished_at?: number;
  found_incompatible?: number;
  filled?: number;
  intros_found?: number;
  checked?: number;
  removed?: number;
  phase?: string;
  error?: string;
  last_title?: string;
  last_error?: string;
  cursor?: number;
  interval_seconds?: number;
  batch_size?: number;
  series_running?: boolean;
  series_key?: string;
  series_done_count?: number;
  series_total?: number;
  series_error?: string;
}

export interface AdminStatusResponse {
  seed: AdminProgressState;
  reconciliation?: AdminProgressState;
  enrich: AdminProgressState;
  credits: AdminProgressState;
  reindex: AdminProgressState;
  probe: AdminProgressState;
  intro_detect?: AdminProgressState;
  episode_fill: AdminProgressState;
  migrate: AdminProgressState;
  prune_non_admin?: AdminProgressState;
  maintenance?: Record<string, { running?: boolean; result?: string; started_at?: number; finished_at?: number }>;
  catalogue_size: number;
}

export interface AdminStats {
  total: number;
  total_size_bytes: number;
  kinds: {
    series_episodes: number;
    movies: number;
    movie_variant_groups: number;
    movie_variant_extras: number;
    standalone: number;
  };
  quality_buckets: Array<[string, number]>;
  enrichment: {
    enriched: number;
    attempted_no_match: number;
    never_attempted: number;
  };
  codec_health: {
    probed_playable: number;
    probed_unplayable: number;
    never_probed: number;
  };
  top_genres: Array<[string, number]>;
  missing_poster: number;
  missing_thumb: number;
  duplicate_groups: number;
  duplicate_extras: number;
  audio_count: number;
  album_count: number;
}

export interface AdminResponse {
  items: AdminItem[];
  catalogueSize: number;
  filteredCount: number;
  page: number;
  totalPages: number;
  pageSize: number;
  filterName: string;
  searchQ: string;
  sortCol: string;
  sortDir: 'asc' | 'desc';
  stats: AdminStats;
  knownSeries: string[];
  filters: AdminFilterOption[];
  sortOptions: AdminFilterOption[];
  capabilities: {
    gemini: boolean;
  };
  status: AdminStatusResponse;
}

export interface AdminActionResponse {
  ok: boolean;
  message: string;
  status?: AdminStatusResponse;
}

export interface AdminSeriesOption {
  key: string;
  title: string;
  count: number;
}

export interface AdminMergeSeriesResponse {
  ok: boolean;
  merged: number;
  target_title: string;
  target_key: string;
}

export interface TelegramAuthUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  auth_date: number;
  hash: string;
}

export interface RelatedRow {
  name: string;
  items: HubCard[];
}

export interface MovieDetailResponse {
  kind: 'movie';
  key: string;
  savedId: string;
  title: string;
  year: number | null;
  overview: string;
  posterUrl: string;
  backdropUrl: string;
  genres: string[];
  runtimeMinutes?: number;
  certification?: string;
  logoUrl?: string;
  director: string;
  directors: PersonLink[];
  cast: PersonLink[];
  imdbHref: string;
  externalRating?: ExternalRating | null;
  trailerKey: string;
  playHref: string;
  classicHref: string;
  variants: VideoChoice[];
  related: RelatedRow[];
}

export interface SeriesEntry {
  rep: VideoChoice;
  variants: VideoChoice[];
  duplicateCount: number;
  progressPct: number;
  watched: boolean;
}

export interface SeriesSeasonBlock {
  season: number | null;
  entries: SeriesEntry[];
}

export interface SeriesDetailResponse {
  kind: 'series';
  key: string;
  savedId: string;
  title: string;
  year: number | null;
  overview: string;
  posterUrl: string;
  backdropUrl: string;
  genres: string[];
  runtimeMinutes?: number;
  certification?: string;
  logoUrl?: string;
  director: string;
  directors: PersonLink[];
  cast: PersonLink[];
  imdbHref: string;
  externalRating?: ExternalRating | null;
  trailerKey: string;
  playHref: string;
  classicHref: string;
  seasonOptions: FilterOption[];
  showSelector: boolean;
  selectedSeason: string;
  episodeCount: number;
  totalEpisodeCount: number;
  seasonCount: number;
  seasonBlocks: SeriesSeasonBlock[];
  tmdbId?: number | null;
  availableSeasons?: number[];
  related: RelatedRow[];
}

export interface AlbumDetailResponse {
  kind: 'album';
  key: string;
  savedId: string;
  title: string;
  artist: string;
  artistHref: string;
  artistCredits?: PersonLink[];
  year: number | null;
  overview: string;
  posterUrl: string;
  backdropUrl: string;
  trackCount: number;
  playHref: string;
  tracks: WatchTrack[];
  related: RelatedRow[];
}

export interface ArtistDetailResponse {
  kind: 'artist';
  key: string;
  title: string;
  subtitle: string;
  artist: string;
  posterUrl: string;
  backdropUrl: string;
  tracks: WatchTrack[];
  albums: HubCard[];
  singles: WatchTrack[];
}

export interface PersonDetailResponse {
  kind: 'person';
  key: string;
  title: string;
  subtitle: string;
  roleLabel: string;
  totalUnique: number;
  posterUrl: string;
  backdropUrl: string;
  castItems: HubCard[];
  directedItems: HubCard[];
}

export type DetailResponse =
  | MovieDetailResponse
  | SeriesDetailResponse
  | AlbumDetailResponse
  | ArtistDetailResponse
  | PersonDetailResponse;

export interface AdminDashboardResponse {
  total: number;
  total_size_bytes: number;
  total_size_label: string;
  kinds: AdminStats['kinds'];
  audio_count: number;
  album_count: number;
  enrichment: AdminStats['enrichment'];
  codec_health: AdminStats['codec_health'];
  top_genres: Array<[string, number]>;
  missing_poster: number;
  missing_thumb: number;
  duplicate_groups: number;
  duplicate_extras: number;
  metadata_quality: {
    video_items: number;
    tmdb_enriched_video_items: number;
    missing_tmdb_metadata?: number;
    missing_credits: number;
    missing_ratings: number;
    missing_tmdb_id: number;
    missing_overview: number;
    missing_year: number;
    missing_cast: number;
    missing_episode_metadata: number;
    missing_playback_markers: number;
    health_score: number;
  };
  credits_backfill: AdminProgressState;
  book_enrichment: AdminProgressState;
  book_count: number;
  book_missing_metadata: number;
  storage_by_quality: Array<{ quality: string; bytes: number; label: string }>;
  storage_by_codec: Array<{ codec: string; bytes: number; label: string }>;
  year_distribution: Array<{ decade: number; count: number }>;
  year_distribution_max: number;
  quality_counts: Record<string, number>;
  top_series: Array<{ key: string; title: string; count: number }>;
  recent_additions: Array<{
    message_id: number; secure_hash: string; title: string; year: number | null;
    file_size: number; fileSizeLabel: string; series_title: string; season: number | null;
    episode: number | null; quality: string; watchHref: string;
  }>;
  largest_items: Array<{
    message_id: number; secure_hash: string; title: string; year: number | null;
    file_size: number; quality: string; watchHref: string; fileSizeLabel: string;
  }>;
}

export interface AdminTrendingGap {
  title: string;
  year: string;
  kind: 'movie' | 'tv';
  poster: string;
  vote: string;
  tmdb_url: string;
}

export interface AdminItemEditPayload {
  title: string;
  year: number | null;
  tags: string;
  description: string;
  fileName: string;
  seriesTitle: string;
  season: number | null;
  episode: number | null;
  episodeEnd: number | null;
  introStart: number | null;
  introEnd: number | null;
  recapStart: number | null;
  recapEnd: number | null;
  chapters: string;
  artist: string;
  albumTitle: string;
  trackNumber: number | null;
  bookSubjects: string;
  bookCollection: string;
  bookCollectionOrder: number | null;
  thumbUrl: string;
  tmdbId: number | null;
  tmdbKind: 'movie' | 'tv';
  adminLocked: string[];
}

export interface AiSuggestResponse {
  title?: string;
  year?: number;
  file_name?: string;
  series_title?: string;
  season?: number;
  episode?: number;
  tags?: string;
  description?: string;
  artist?: string;
  album_title?: string;
  track_number?: number;
  reasoning?: string;
  error?: string;
}

export interface TmdbPreviewResult {
  tmdb_id: number;
  kind: string;
  title: string;
  year: number | null;
  overview: string;
  poster_path: string;
  genres: string[];
  imdb_id: string;
  error?: string;
}

// ── TeleDirect Photos ─────────────────────────────────────────────────────

export interface Photo {
  id: string;
  messageId: number;
  kind: 'image' | 'video';
  fileName: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  takenAt: string | null;
  camera: string | null;
  gps: { lat: number; lon: number } | null;
  place: string | null;
  favorite: boolean;
  albumIds: string[];
  deleted: boolean;
  deletedAt: string | null;
  thumbsReady: boolean;
  uploadedAt: string | null;
}

/** One geotagged photo marker for the map view. */
export interface PhotoMapPoint {
  id: string;
  lat: number;
  lon: number;
  takenAt: string | null;
  kind: string | null;
}

export interface PhotosMemoriesGroup {
  yearsAgo: number;
  items: Photo[];
}

export interface PhotosMemoriesResponse {
  monthDay: string;
  groups: PhotosMemoriesGroup[];
}

export interface PhotoAlbum {
  id: string;
  name: string;
  coverMessageId: number | null;
  createdAt: string | null;
  sort: number;
  /** Non-deleted member count; absent on backends predating the aggregation. */
  photoCount?: number;
  /** Photo id for the cover thumbnail; null/absent when the album is empty. */
  coverPhotoId?: string | null;
}

export interface PhotosChannelStatus {
  connected: boolean;
  channelId?: number;
  status?: 'active' | 'disconnected' | 'frozen';
  beta?: boolean;
  photoCount?: number;
  botUsername?: string | null;
  addToChannelUrl?: string | null;
  scan?: {
    state: 'running' | 'done' | 'paused' | 'error';
    enqueued?: number;
    error?: string;
    at?: string;
  } | null;
}

export interface PendingPhotoChannel {
  channelId: number | null;
  title?: string | null;
}

export interface TimelineResponse {
  items: Photo[];
  nextCursor: string | null;
}

/** Server-side search/filter params — all optional, all composable. */
export interface PhotoSearchParams {
  q?: string;
  kind?: string;
  camera?: string;
  place?: string;
  takenAfter?: string;
  takenBefore?: string;
  minSize?: number;
}

/** Filter-chip counts for the current search/album context. */
export interface PhotoFacets {
  kinds: Record<string, number>;
  cameras: Array<{ camera: string; count: number }>;
  places: Array<{ place: string; count: number }>;
  months: Array<{ year: number; month: number; count: number }>;
}

export interface PhotoUploadResult {
  fileName: string;
  duplicate?: boolean;
  id?: string;
  messageId?: number;
  albumId?: string | null;
  sha256?: string;
  error?: string;
}
