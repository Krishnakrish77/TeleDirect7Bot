import { type CSSProperties, DragEvent, MouseEvent, TouchEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { attachUserSubtitle, deleteContinueEntry, fetchAudioTracks, fetchContinueMap, fetchSubtitles, fetchWatch, recordWatchHistory, saveContinueEntry, searchUserSubtitles } from '../api';
import { BookmarkIcon, CaptionsIcon, CheckIcon, ChevronRightIcon, DownloadIcon, FilmIcon, HeartIcon, InfoIcon, ListIcon, ListPlusIcon, MaximizeIcon, MoreVerticalIcon, PauseIcon, PictureInPictureIcon, PlayIcon, SearchIcon, ShareIcon, ShuffleIcon, SkipBackIcon, SkipForwardIcon, VolumeIcon, XIcon } from '../icons';
import { formatClock, RESTORE_AUDIO_MEDIA_SESSION_EVENT, type AudioPlayerHandle, type PlayerState } from '../hooks/audio';
import type { AudioTrackOption, SubtitleSearchResult, SubtitleTrack, WatchResponse, WatchTrack, WatchVideo } from '../types';
import { ErrorPanel, LoadingRows } from './common';
import { LyricsFlipCard, LyricsPanel } from './lyrics';
import { RatingControls } from './rating';
import { AudioPlaybackIssue, AudioSettingsControls, AudioSettingsDisclosure, useCompactAudioLayout } from './audioPlayer';
import { attachHls, enablePauseBuffering, hlsUrl } from '../media/hls';
import { attachPgs, isPgsTrack } from '../media/pgs';
import { revokeSubtitleTrack, subtitleFileToTrack, subtitleTextToTrack } from '../media/subtitles';
import { buildVlcHref } from '../media/vlc';
import { isLocallyWatched, markLocallyWatched } from '../utils/localWatched';
import { isContinueSuppressed } from '../utils/continueWatching';
import { updateSetting, useSettings } from '../utils/settings';
import { getDeviceId } from '../utils/device';
import { uniqueMetadataParts } from '../utils/metadata';
import { playbackOptionInfo } from '../utils/playbackOptions';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';

function isWatchTrack(item: WatchResponse['item']): item is WatchTrack {
  return item.type === 'track' && 'appHref' in item;
}

function isWatchVideo(item: WatchResponse['item']): item is WatchVideo {
  return item.type === 'video' && 'directSrc' in item;
}

export const STILL_WATCHING_TIMEOUT_MS = 45 * 60 * 1000;
const NEXT_EPISODE_COUNTDOWN_SECONDS = 8;

type NextEpisode = NonNullable<WatchVideo['nextEpisode']>;
type EpisodeNavigator = NonNullable<WatchVideo['episodeNavigator']>;

function isVideoChromeTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    'button, a, input, select, textarea, label, .video-controls, .video-options-menu, .episode-navigator, .skip-intro, .next-episode-card, .video-overlay-message, .still-watching-overlay',
  ));
}

function previewTimeAtPointer(target: HTMLInputElement, clientX: number, rangeMax: number): number {
  const bounds = target.getBoundingClientRect();
  if (bounds.width <= 0) return 0;
  const progress = Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
  return Math.round(progress * rangeMax);
}

function retryDelayMs(response: Response): number {
  const retryAfter = Number(response.headers.get('Retry-After'));
  return Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30_000) : 4_000;
}

function VideoInfoSection({ video }: { video: WatchVideo }) {
  const meta = video.metadata;
  const isEpisode = Boolean(video.episodeLabel);
  const genres = (video.genres.length ? video.genres : meta.genres).slice(0, 5);
  const overview = (video.episodeOverview || video.overview || meta.overview || '').trim();
  const facts = uniqueMetadataParts([
    video.episodeLabel,
    formatEpisodeAirDate(video.firstAired),
    video.year || meta.year,
    video.durationLabel,
    video.fileSizeLabel,
    video.quality,
  ]);
  const directors = meta.directors.length
    ? meta.directors
    : meta.director
      ? [{ name: meta.director, href: `/person/${encodeURIComponent(meta.director.toLowerCase().replace(/\s+/g, '-'))}` }]
      : [];
  const cast = meta.cast.slice(0, 6);
  const infoTitle = (meta.title || video.title).trim();
  const kindLabel = isEpisode || video.subtitle.toLowerCase().includes('s0')
    ? 'About this episode'
    : 'About this title';
  const sectionTitle = isEpisode
    ? (video.episodeTitle && video.episodeTitle !== video.title ? video.episodeTitle : 'Episode details')
    : infoTitle && infoTitle !== video.title ? infoTitle : 'Overview';
  const series = isEpisode ? (video.episodeNavigator?.title || meta.title) : '';
  const seriesHref = isEpisode ? video.episodeNavigator?.seriesHref : '';

  if (!overview && !facts.length && !genres.length && !directors.length && !cast.length && !meta.imdbHref) {
    return null;
  }

  return (
    <section className="video-info-section" aria-label="Movie and series information">
      <div className="video-info-copy">
        <p className="eyebrow">{kindLabel}</p>
        <h2 dir="auto">{sectionTitle}</h2>
        {series && series !== sectionTitle && (
          <p className="video-info-series-context">
            From {seriesHref ? <a href={seriesHref} dir="auto">{series}</a> : <span dir="auto">{series}</span>}
          </p>
        )}
        {overview && <p className="video-info-overview">{overview}</p>}
        {(facts.length > 0 || genres.length > 0) && (
          <div className="video-info-chips" aria-label="Media details">
            {facts.map((fact) => <span key={fact}>{fact}</span>)}
            {genres.map((genre) => <span key={genre}>{genre}</span>)}
          </div>
        )}
      </div>
      {(directors.length > 0 || cast.length > 0 || meta.imdbHref) && (
        <dl className="video-info-credits">
          {directors.length > 0 && (
            <div>
              <dt>{directors.length === 1 ? 'Director' : 'Directors'}</dt>
              <dd>
                {directors.slice(0, 3).map((person) => (
                  <a key={person.href || person.name} href={person.href}>{person.name}</a>
                ))}
              </dd>
            </div>
          )}
          {cast.length > 0 && (
            <div>
              <dt>Cast</dt>
              <dd>
                {cast.map((person) => (
                  <a key={person.href || person.name} href={person.href}>{person.name}</a>
                ))}
              </dd>
            </div>
          )}
          {meta.imdbHref && (
            <div>
              <dt>Links</dt>
              <dd>
                <a href={meta.imdbHref}>IMDb</a>
              </dd>
            </div>
          )}
        </dl>
      )}
    </section>
  );
}

function formatEpisodeAirDate(value?: string): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  }).format(date);
}

function nextEpisodeLabel(nextEpisode: NextEpisode): string {
  if (typeof nextEpisode.season === 'number' && typeof nextEpisode.episode === 'number') {
    return `S${String(nextEpisode.season).padStart(2, '0')}E${String(nextEpisode.episode).padStart(2, '0')}`;
  }
  if (typeof nextEpisode.episode === 'number') return `Episode ${nextEpisode.episode}`;
  return '';
}

function NextEpisodePanel({
  nextEpisode,
  autoplay,
  countdown,
  playHref,
  onReplay,
  onDismiss,
  onToggleAutoplay,
}: {
  nextEpisode: NextEpisode;
  autoplay: boolean;
  countdown: number;
  playHref: string;
  onReplay: () => void;
  onDismiss: () => void;
  onToggleAutoplay: () => void;
}) {
  const label = nextEpisodeLabel(nextEpisode);
  const safeCountdown = Math.max(0, Math.min(NEXT_EPISODE_COUNTDOWN_SECONDS, countdown));
  const progress = autoplay ? Math.round((safeCountdown / NEXT_EPISODE_COUNTDOWN_SECONDS) * 100) : 0;
  return (
    <div className="next-episode-card" role="dialog" aria-labelledby="next-episode-title">
      <div className="next-episode-art">
        <img src={nextEpisode.posterUrl} alt="" decoding="async" />
        {label && <span>{label}</span>}
      </div>
      <div className="next-episode-copy">
        <p className="eyebrow">{autoplay ? `Playing next in ${safeCountdown}s` : 'Up next'}</p>
        <strong id="next-episode-title" dir="auto">{nextEpisode.title}</strong>
        {label && <span>{label}</span>}
        <div className="next-episode-actions">
          <Button asChild>
            <a href={playHref}>
            <PlayIcon />
            <span>Play now</span>
            </a>
          </Button>
          <Button type="button" variant="secondary" onClick={onReplay}>
            <SkipBackIcon />
            <span>Replay</span>
          </Button>
          <Button type="button" variant="secondary" onClick={onDismiss}>Stay here</Button>
        </div>
      </div>
      <div className="next-episode-side">
        <div
          className={autoplay ? 'next-countdown active' : 'next-countdown'}
          role="timer"
          aria-label={autoplay ? `${safeCountdown} seconds until next episode` : 'Autoplay paused'}
          style={{ '--next-progress': `${progress}%` } as CSSProperties}
        >
          {autoplay ? <span>{safeCountdown}</span> : <PlayIcon />}
        </div>
        <label className="next-autoplay-toggle">
          <input type="checkbox" checked={autoplay} onChange={onToggleAutoplay} />
          <span>Autoplay</span>
        </label>
      </div>
    </div>
  );
}

function EpisodeNavigatorSheet({
  navigator,
  onClose,
  container,
}: {
  navigator: EpisodeNavigator;
  onClose: () => void;
  container?: HTMLElement | null;
}) {
  const [seasonKey, setSeasonKey] = useState(navigator.currentSeason);
  const season = navigator.seasons.find((entry) => entry.key === seasonKey) || navigator.seasons[0];

  useEffect(() => setSeasonKey(navigator.currentSeason), [navigator.currentSeason]);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="episode-navigator-panel" aria-labelledby="episode-navigator-title" container={container}>
        <div className="episode-navigator-grabber" aria-hidden="true" />
        <header className="episode-navigator-header">
          <div>
            <p className="eyebrow">Now watching</p>
            <DialogTitle asChild><h2 id="episode-navigator-title" dir="auto">{navigator.title}</h2></DialogTitle>
            <DialogDescription className="sr-only">Choose an episode to play.</DialogDescription>
          </div>
          <Button type="button" variant="ghost" size="icon" onClick={onClose} aria-label="Close episode picker">×</Button>
        </header>
        <div className="episode-season-tabs" role="tablist" aria-label="Seasons">
          {navigator.seasons.map((option) => (
            <button
              key={option.key}
              type="button"
              role="tab"
              aria-selected={season?.key === option.key}
              className={season?.key === option.key ? 'active' : ''}
              onClick={() => setSeasonKey(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
        {season && (
          <div className="episode-navigator-list" role="tabpanel" aria-label={season.label}>
            {season.entries.map((episode) => {
              const watched = Boolean(episode.watched) || isLocallyWatched(episode.key);
              const body = <>
                <img src={episode.posterUrl} alt="" loading="lazy" decoding="async" />
                <span className="episode-navigator-copy">
                  <strong>{episode.label}</strong>
                  <span dir="auto">{episode.title}</span>
                  <small>{[episode.durationLabel, episode.quality].filter(Boolean).join(' · ')}</small>
                </span>
                {episode.current
                  ? <span className="episode-navigator-now">Playing</span>
                  : watched
                    ? <span className="episode-navigator-watched"><CheckIcon /> Watched</span>
                    : <PlayIcon />}
              </>;
              return episode.current ? (
                <div key={episode.key} className="episode-navigator-row current" aria-current="true">{body}</div>
              ) : (
                <a key={episode.key} className="episode-navigator-row" href={episode.playHref}>{body}</a>
              );
            })}
          </div>
        )}
        <a className="episode-navigator-series" href={navigator.seriesHref}>
          <span>View all episodes</span>
          <ChevronRightIcon />
        </a>
      </DialogContent>
    </Dialog>
  );
}

function SubtitleSearchSheet({
  title,
  results,
  status,
  searching,
  attaching,
  onSearch,
  onAttach,
  onClose,
  container,
}: {
  title: string;
  results: SubtitleSearchResult[];
  status: string;
  searching: boolean;
  attaching: string;
  onSearch: () => void;
  onAttach: (result: SubtitleSearchResult) => void;
  onClose: () => void;
  container?: HTMLElement | null;
}) {
  // Group results by language (stable order: first appearance). Languages
  // with more results first so the user's likeliest language is on top.
  const groups = useMemo(() => {
    const order: string[] = [];
    const byLang = new Map<string, SubtitleSearchResult[]>();
    for (const result of results) {
      const lang = (result.language || 'und').trim() || 'und';
      const bucket = byLang.get(lang);
      if (bucket) bucket.push(result);
      else {
        byLang.set(lang, [result]);
        order.push(lang);
      }
    }
    return order
      .sort((left, right) => (byLang.get(right)?.length ?? 0) - (byLang.get(left)?.length ?? 0))
      .map((lang) => ({ lang, items: byLang.get(lang) ?? [] }));
  }, [results]);

  const [languageFilter, setLanguageFilter] = useState('');
  // A fresh search can drop the filtered language; fall back to all results
  // instead of showing an empty sheet.
  const filterPresent = !languageFilter || groups.some(({ lang }) => lang === languageFilter);
  const effectiveFilter = filterPresent ? languageFilter : '';
  const visibleGroups = effectiveFilter ? groups.filter(({ lang }) => lang === effectiveFilter) : groups;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="subtitle-search-sheet" aria-labelledby="subtitle-search-title" container={container}>
        <header className="subtitle-search-header">
          <div>
            <p className="eyebrow">Online subtitles</p>
            <DialogTitle asChild><h2 id="subtitle-search-title">{title}</h2></DialogTitle>
            <DialogDescription>Choose a subtitle release that matches your video.</DialogDescription>
          </div>
          <Button type="button" variant="ghost" size="icon-sm" className="icon-button" onClick={onClose} aria-label="Close subtitle search"><XIcon /></Button>
        </header>
        <div className="subtitle-search-actions">
          <Button type="button" onClick={onSearch} disabled={searching}>
            <SearchIcon />
            <span>{searching ? 'Searching…' : results.length ? 'Search again' : 'Find subtitles'}</span>
          </Button>
          {groups.length > 1 && (
            <select
              value={effectiveFilter}
              onChange={(event) => setLanguageFilter(event.currentTarget.value)}
              aria-label="Filter subtitles by language"
            >
              <option value="">All languages</option>
              {groups.map(({ lang, items }) => (
                <option key={lang} value={lang}>{lang === 'und' ? 'Unknown language' : lang} ({items.length})</option>
              ))}
            </select>
          )}
          {status && <p className="subtitle-search-status" role="status">{status}</p>}
        </div>
        {results.length > 0 && (
          <div className="subtitle-search-results" aria-label="Subtitle search results">
            {visibleGroups.map(({ lang, items }) => (
              <section key={lang} className="subtitle-search-lang">
                <h3>{items[0]?.label && items.every((item) => item.label === items[0].label)
                  ? items[0].label
                  : lang === 'und' ? 'Unknown language' : lang}</h3>
                {items.map((result) => (
                  <Button key={result.id} type="button" variant="outline" className="subtitle-search-result" onClick={() => onAttach(result)} disabled={Boolean(attaching)}>
                    <span>
                      <strong>{result.label || result.language || 'Subtitles'}</strong>
                      <small>{[result.release, result.source].filter(Boolean).join(' · ') || result.fileName}</small>
                    </span>
                    <b>{attaching === result.id ? 'Adding…' : 'Add'}</b>
                  </Button>
                ))}
              </section>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function WatchPage({
  watchKey,
  audio,
  onOpenQueue,
  onAddToPlaylist,
  savedIds,
  onToggleSaved,
  serverSyncEnabled = false,
  canDownload = true,
  navigate,
}: {
  watchKey: string;
  audio: AudioPlayerHandle;
  onOpenQueue: () => void;
  onAddToPlaylist?: (track: WatchTrack) => void;
  savedIds?: Set<string>;
  onToggleSaved?: (itemId: string) => void;
  serverSyncEnabled?: boolean;
  canDownload?: boolean;
  navigate: (href: string, replace?: boolean) => void;
}) {
  const { player, playTrack, playRelative, playQueueIndex, addToQueue, shuffleQueue,
    togglePlayback, seek, cycleRepeatMode, setVolume, toggleMute,
    confirmNext, cancelNext } = audio;
  const [data, setData] = useState<WatchResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const compactAudioLayout = useCompactAudioLayout();
  const [audioSettingsOpen, setAudioSettingsOpen] = useState(false);
  const [audioSeekPreview, setAudioSeekPreview] = useState<number | null>(null);
  const audioDragRef = useRef(false);
  // Latest preview value, readable synchronously: a single click dispatches
  // pointerdown/input/pointerup in one task, and React re-renders only after
  // the whole batch — an onPointerUp reading the `audioSeekPreview` state
  // would see the pre-click value and skip the seek (the "two clicks to
  // seek" bug).
  const audioSeekPreviewRef = useRef<number | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    fetchWatch(watchKey, controller.signal)
      .then(setData)
      .catch((err: Error) => {
        if (controller.signal.aborted) return;
        setError(err.message || 'Unable to load this item');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [watchKey]);

  useEffect(() => {
    setAudioSeekPreview(null);
  }, [watchKey]);

  if (loading) {
    return (
      <main className="watch-main">
        <LoadingRows />
      </main>
    );
  }

  if (error || !data) {
    return (
      <main className="watch-main">
        <ErrorPanel message={error || 'Unable to load this item'} />
      </main>
    );
  }

  if (isWatchVideo(data.item)) {
    return (
      <VideoWatchPage
        key={data.item.key}
        video={data.item}
        serverSyncEnabled={serverSyncEnabled}
        canDownload={canDownload}
        navigate={navigate}
        savedIds={savedIds}
        onToggleSaved={onToggleSaved}
      />
    );
  }

  if (!isWatchTrack(data.item)) {
    const card = data.item;
    return (
      <main className="watch-main">
        <section className="watch-fallback">
          <img src={card.posterUrl} alt="" decoding="async" />
          <div>
            <p className="eyebrow">{card.mediaKind || 'Media'}</p>
            <h1 dir="auto">{card.title}</h1>
            <p>{card.overview || card.subtitle || 'Open this item to start watching.'}</p>
            <a className="primary-action" href={data.classicHref || card.href}>
              <PlayIcon />
              <span>Open player</span>
            </a>
          </div>
        </section>
      </main>
    );
  }

  const urlTrack = data.item;
  const queue = data.albumTracks?.length ? data.albumTracks : [urlTrack];
  // Like identity — the server's likeId names the work (episode/movie); for
  // audio tracks it's the upload itself.
  const trackLikeId = urlTrack.likeId ?? urlTrack.itemId;
  // When the queue auto-advances (or the user skips) while this page is open,
  // follow the player's track — the page must reflect what's audible now, not
  // the track in the URL. Fall back to the URL track when the player moved to
  // something outside this album queue (another page's queue took over).
  const queueTrack = queue.find((item) => item.key === player.track?.key);
  const track = queueTrack || urlTrack;
  const current = player.track?.key === track.key && Boolean(queueTrack);
  const playing = current && player.playing;
  const duration = current ? player.duration || track.duration || 0 : track.duration || 0;
  const currentTime = current ? player.currentTime : 0;
  const rangeMax = Math.max(1, Math.round(duration));
  const prevAvailable = current
    ? player.queueIndex > 0
    : Boolean(data.prev);
  const nextAvailable = current
    ? player.queueIndex + 1 < player.queue.length
    : Boolean(data.next);
  const shareAudio = async () => {
    const payload = { title: track.title, url: window.location.href };
    if (navigator.share) {
      try { await navigator.share(payload); } catch (_) { return; }
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(window.location.href).catch(() => undefined);
    }
  };

  return (
    <main className="watch-main audio-watch-main">
      <section className="audio-watch">
        <LyricsFlipCard
          track={track}
          currentTime={currentTime}
          seek={(seconds) => {
            if (!current) {
              playTrack(track, queue);
              window.setTimeout(() => seek(seconds), 0);
              return;
            }
            seek(seconds);
          }}
        />
        <div className="audio-details">
          <div className="audio-hero-copy">
            <p className="eyebrow">{[track.format || 'Music', queue.length > 1 ? `${queue.length} tracks` : ''].filter(Boolean).join(' - ')}</p>
            <h1 dir="auto">{track.title}</h1>
            <p className="audio-subtitle">
              {[track.artist, track.albumTitle].filter(Boolean).join(' - ')}
            </p>
            {track.qualityLabel && track.qualityLabel !== track.format && (
              <p className="audio-quality-badge">{track.qualityLabel}</p>
            )}
            {track.overview && <p className="audio-overview">{track.overview}</p>}
          </div>

          <div className="audio-player-surface">
            <div className="audio-player-surface-head">
              <span>Now playing</span>
              <span>{queue.length > 1 ? `${queue.length} tracks in this album` : track.format || 'Audio'}</span>
            </div>
            <div className="watch-controls">
              <div className="audio-transport" aria-label="Track controls">
                <button
                  type="button"
                  className="icon-button player-nav"
                  onClick={() => (current ? playRelative(-1) : data.prev && playTrack(data.prev, queue))}
                  disabled={!prevAvailable}
                  aria-label="Previous track"
                >
                  <SkipBackIcon />
                </button>
                <button
                  type="button"
                  className="player-play"
                  onClick={() => togglePlayback(track, queue)}
                  aria-label={playing ? 'Pause' : 'Play'}
                >
                  {playing ? <PauseIcon /> : <PlayIcon />}
                </button>
                <button
                  type="button"
                  className="icon-button player-nav"
                  onClick={() => (current ? playRelative(1) : data.next && playTrack(data.next, queue))}
                  disabled={!nextAvailable}
                  aria-label="Next track"
                >
                  <SkipForwardIcon />
                </button>
              </div>
              <div className="audio-control-utilities" aria-label="Playback utilities">
                <button
                  type="button"
                  className="icon-button player-nav"
                  onClick={onOpenQueue}
                  aria-label="Open queue"
                >
                  <ListIcon />
                </button>
              </div>
            </div>

            <div className="watch-progress">
              <span>{formatClock(currentTime)}</span>
              <div className="audio-scrub-wrap">
                {audioSeekPreview !== null && (
                  <output
                    className="audio-seek-preview"
                    style={{ '--seek-preview-position': `${Math.max(0, Math.min(100, (audioSeekPreview / rangeMax) * 100))}%` } as CSSProperties}
                  >
                    {formatClock(audioSeekPreview)}
                  </output>
                )}
                <input
                  type="range"
                  min="0"
                  max={rangeMax}
                  value={Math.min(rangeMax, Math.round(currentTime))}
                  onFocus={() => setAudioSeekPreview(currentTime)}
                  onBlur={() => setAudioSeekPreview(null)}
                  onPointerEnter={(event) => setAudioSeekPreview(previewTimeAtPointer(event.currentTarget, event.clientX, rangeMax))}
                  onPointerDown={(event) => {
                    audioDragRef.current = true;
                    const next = previewTimeAtPointer(event.currentTarget, event.clientX, rangeMax);
                    audioSeekPreviewRef.current = next;
                    setAudioSeekPreview(next);
                  }}
                  onPointerMove={(event) => {
                    const next = previewTimeAtPointer(event.currentTarget, event.clientX, rangeMax);
                    audioSeekPreviewRef.current = next;
                    setAudioSeekPreview(next);
                  }}
                  onPointerUp={() => {
                    // Commit once per drag, not per pixel.
                    audioDragRef.current = false;
                    if (audioSeekPreviewRef.current !== null) seek(audioSeekPreviewRef.current);
                  }}
                  onPointerCancel={() => {
                    audioDragRef.current = false;
                    audioSeekPreviewRef.current = null;
                    setAudioSeekPreview(null);
                  }}
                  onPointerLeave={() => setAudioSeekPreview(null)}
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value);
                    audioSeekPreviewRef.current = next;
                    setAudioSeekPreview(next);
                    if (!audioDragRef.current) seek(next); // keyboard arrows
                  }}
                  disabled={!current}
                  aria-label="Playback position"
                />
              </div>
              <span>{formatClock(duration)}</span>
            </div>
            {player.error && current && (
              <AudioPlaybackIssue
                live="status"
                message={player.error}
                track={track}
                onRetry={() => togglePlayback(track, queue)}
              />
            )}
            <div className="audio-toolbar">
              <div className="audio-actions">
                {onToggleSaved && (
                  <button
                    type="button"
                    className={savedIds?.has(trackLikeId) ? 'secondary-action saved-action' : 'secondary-action'}
                    onClick={() => onToggleSaved(trackLikeId)}
                    aria-label={savedIds?.has(trackLikeId) ? 'Remove from liked songs' : 'Like this song'}
                  >
                    <HeartIcon filled={savedIds?.has(trackLikeId)} />
                    <span>{savedIds?.has(trackLikeId) ? 'Liked' : 'Like'}</span>
                  </button>
                )}
                {canDownload && (
                  <a className="secondary-action" href={track.downloadHref || track.streamHref} download>
                    <DownloadIcon />
                    <span>Download</span>
                  </a>
                )}
                <button type="button" className="secondary-action" onClick={shareAudio}>
                  <ShareIcon />
                  <span>Share</span>
                </button>
                {track.albumHref && (
                  <a className="secondary-action" href={track.albumHref}>
                    <ListIcon />
                    <span>Album</span>
                  </a>
                )}
              </div>
              {compactAudioLayout ? (
                <AudioSettingsDisclosure open={audioSettingsOpen} onToggle={() => setAudioSettingsOpen((value) => !value)}>
                  <AudioSettingsControls
                    player={player}
                    cycleRepeatMode={cycleRepeatMode}
                    setVolume={setVolume}
                    toggleMute={toggleMute}
                    className="audio-watch-settings"
                  />
                </AudioSettingsDisclosure>
              ) : (
                <AudioSettingsControls
                  player={player}
                  cycleRepeatMode={cycleRepeatMode}
                  setVolume={setVolume}
                  toggleMute={toggleMute}
                  className="audio-watch-settings"
                />
              )}
            </div>
          </div>
          {player.nextTrack && (
            <div className="next-track-card inline-next-track-card">
              <p className="eyebrow">Up next - {player.nextCountdown}s</p>
              <strong>{player.nextTrack.title}</strong>
              <span>{[player.nextTrack.artist, player.nextTrack.albumTitle].filter(Boolean).join(' - ')}</span>
              <div>
                <button type="button" className="primary-action" onClick={confirmNext}>
                  <PlayIcon />
                  <span>Play now</span>
                </button>
                <button type="button" className="secondary-action" onClick={cancelNext}>Cancel</button>
              </div>
            </div>
          )}
          {player.queueToast && <p className="queue-toast" role="status">{player.queueToast}</p>}
          <LyricsPanel
            className="audio-watch-lyrics"
            track={track}
            currentTime={currentTime}
            seek={(seconds) => {
              if (!current) {
                playTrack(track, queue);
                window.setTimeout(() => seek(seconds), 0);
                return;
              }
              seek(seconds);
            }}
          />
        </div>
      </section>

      {queue.length > 1 && (
        <section className="track-list-section audio-queue-section">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Album</p>
              <h2>{track.albumTitle || 'Tracks'}</h2>
            </div>
            <button type="button" className="secondary-action" onClick={() => shuffleQueue(queue)}>
              <ShuffleIcon />
              <span>Shuffle</span>
            </button>
          </div>
          <div className="track-list">
            {queue.map((item, index) => {
              const active = player.track?.key === item.key;
              return (
                <a
                  key={item.key}
                  className={[
                    'track-row',
                    onAddToPlaylist ? 'has-playlist' : '',
                    active ? 'active' : '',
                  ].filter(Boolean).join(' ')}
                  href={item.appHref}
                >
                  <span className="track-number">{item.trackNumber || '–'}</span>
                  <span className="track-title">
                    <strong>{item.title}</strong>
                    <span>{[item.artist, item.qualityLabel].filter(Boolean).join(' - ')}</span>
                  </span>
                  <span className="track-duration">{item.durationLabel}</span>
                  <button
                    type="button"
                    className="icon-button"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      togglePlayback(item, queue);
                    }}
                    aria-label={active && player.playing ? `Pause ${item.title}` : `Play ${item.title}`}
                  >
                    {active && player.playing ? <PauseIcon /> : <PlayIcon />}
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      addToQueue(item, true);
                    }}
                    aria-label={`Play ${item.title} next`}
                  >
                    <ListIcon />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    onClick={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      addToQueue(item, false);
                    }}
                    aria-label={`Add ${item.title} to queue`}
                  >
                    <span aria-hidden="true">+</span>
                  </button>
                  {onAddToPlaylist && (
                    <button
                      type="button"
                      className="icon-button"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        onAddToPlaylist(item);
                      }}
                      aria-label={`Add ${item.title} to playlist`}
                    >
                      <ListPlusIcon />
                    </button>
                  )}
                </a>
              );
            })}
          </div>
        </section>
      )}
    </main>
  );
}

function VideoWatchPage({
  video,
  serverSyncEnabled = false,
  canDownload = true,
  navigate,
  savedIds,
  onToggleSaved,
}: {
  video: WatchVideo;
  serverSyncEnabled?: boolean;
  canDownload?: boolean;
  navigate: (href: string, replace?: boolean) => void;
  savedIds?: Set<string>;
  onToggleSaved?: (itemId: string) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);
  const pauseBufferCleanupRef = useRef<(() => void) | null>(null);
  const subInputRef = useRef<HTMLInputElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [seekPreview, setSeekPreview] = useState<number | null>(null);
  const [seekPreviewFrame, setSeekPreviewFrame] = useState('');
  const [duration, setDuration] = useState(video.duration || 0);
  // Start with the original stream. Modern devices can hardware-decode some
  // formats (including this library's 10-bit HEVC uploads) that a static
  // codec allow-list would reject. HLS remains an automatic fallback.
  // Exception: sources whose audio codec Chromium can't decode (AC3/EAC3/
  // DTS) start in HLS — video would render with silent audio and never
  // raise a media error to trigger the fallback path.
  const [sourceMode, setSourceMode] = useState<'direct' | 'hls'>(video.preferHls ? 'hls' : 'direct');
  const [audioIndex, setAudioIndex] = useState(0);
  const [subtitles, setSubtitles] = useState<SubtitleTrack[]>([]);
  const [activeSub, setActiveSub] = useState('');
  const [resolvedSubtitle, setResolvedSubtitle] = useState<{ id: string; url: string } | null>(null);
  const [subtitleLoadStatus, setSubtitleLoadStatus] = useState('');
  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>([]);
  const [customSubtitles, setCustomSubtitles] = useState<SubtitleTrack[]>([]);
  const [subtitleUploadStatus, setSubtitleUploadStatus] = useState('');
  const [subtitleSearchStatus, setSubtitleSearchStatus] = useState('');
  const [subtitleResults, setSubtitleResults] = useState<SubtitleSearchResult[]>([]);
  const [subtitleSearching, setSubtitleSearching] = useState(false);
  const [subtitleAttaching, setSubtitleAttaching] = useState('');
  const [subtitleSearchOpen, setSubtitleSearchOpen] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [brightness, setBrightness] = useState(1);
  const [error, setError] = useState(video.knownUnplayable ? 'This file is marked as difficult for browser playback.' : '');
  const [playbackAttempt, setPlaybackAttempt] = useState(0);
  const [showNext, setShowNext] = useState(false);
  const [nextCountdown, setNextCountdown] = useState(5);
  // Cross-device handoff: when this tab regains focus and another device has
  // advanced this title, offer to jump forward instead of yanking the playhead.
  const [handoff, setHandoff] = useState<{ pos: number; label: string } | null>(null);
  const [toast, setToast] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [stillWatchingPrompt, setStillWatchingPrompt] = useState(false);
  const [stillWatchingActivity, setStillWatchingActivity] = useState(0);
  const hlsFailedRef = useRef(false);
  const directFallbackTriedRef = useRef(false);
  const controlsTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const stillWatchingTimerRef = useRef<number | null>(null);
  const hlsLoadingRef = useRef(false);
  const seekPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrubbingRef = useRef(false);
  const scrubDraggingRef = useRef(false);
  // Latest preview value, readable synchronously: a single click dispatches
  // pointerdown/input/pointerup in one task, and React re-renders only after
  // the whole batch — an onPointerUp reading the `seekPreview` state would
  // see the pre-click value and skip the seek (the "two clicks to seek" bug).
  const seekPreviewRef = useRef<number | null>(null);
  const lastStillWatchingActivityRef = useRef<number | null>(null);
  const pendingServerResumeRef = useRef(false);
  const pendingResumeMaxPositionRef = useRef(0);
  const continueSessionStartedRef = useRef(Date.now());
  const settings = useSettings();
  const autoplayNext = settings.autoplayNext;
  const setAutoplayNext = useCallback((value: boolean | ((enabled: boolean) => boolean)) => {
    updateSetting('autoplayNext', typeof value === 'function' ? value(settings.autoplayNext) : value);
  }, [settings.autoplayNext]);
  const gestureRef = useRef({
    x: 0,
    y: 0,
    t: 0,
    moved: false,
    lastTap: 0,
    active: false,
    volumeStart: 1,
    brightnessStart: 1,
  });

  const hasHls = Boolean(video.hlsSrc);
  const sourceSrc = sourceMode === 'hls' && hasHls ? hlsUrl(video.hlsSrc, audioIndex) : video.directSrc;
  const allSubtitles = useMemo(() => [...subtitles, ...customSubtitles], [customSubtitles, subtitles]);
  const defaultAudioTrack = useMemo(() => audioTracks.find((track) => track.index === 0), [audioTracks]);
  const selectableAudioTracks = useMemo(() => audioTracks.filter((track) => track.index !== 0), [audioTracks]);
  const vlcHref = useMemo(
    () => buildVlcHref(video.absoluteStreamHref || video.streamHref || video.vlcHref.replace(/^vlc:\/\//, ''), video.vlcTrackingToken),
    [video.absoluteStreamHref, video.streamHref, video.vlcHref, video.vlcTrackingToken],
  );
  const rangeMax = Math.max(1, Math.round(duration || video.duration || 0));
  const hasIntro = video.introEnd > video.introStart;
  const hasRecap = video.recapEnd > video.recapStart;
  const showSkipIntro = hasIntro && currentTime >= video.introStart && currentTime < video.introEnd;
  const showSkipRecap = hasRecap && currentTime >= video.recapStart && currentTime < video.recapEnd;
  const activeSubtitle = allSubtitles.find((track) => track.id === activeSub);
  const playableSubtitle = activeSubtitle && resolvedSubtitle?.id === activeSubtitle.id
    ? { ...activeSubtitle, url: resolvedSubtitle.url }
    : null;
  const chapters = useMemo(() => {
    const total = duration || video.duration || 0;
    return (video.chapters || [])
      .filter((chapter) => Number.isFinite(chapter.start) && chapter.start >= 0 && (!total || chapter.start < total))
      .slice()
      .sort((a, b) => a.start - b.start);
  }, [duration, video.chapters, video.duration]);
  const activeChapter = useMemo(() => {
    let active: (typeof chapters)[number] | null = null;
    for (const chapter of chapters) {
      if (chapter.start <= currentTime + 0.5) active = chapter;
      else break;
    }
    return active;
  }, [chapters, currentTime]);
  const displaySubtitle = video.subtitle && video.subtitle !== video.quality ? video.subtitle : '';
  const shellClass = [
    controlsVisible || menuOpen || episodesOpen || subtitleSearchOpen || shortcutsOpen || stillWatchingPrompt ? 'video-shell controls-visible' : 'video-shell controls-hidden',
    video.knownUnplayable ? 'video-unplayable' : '',
  ].filter(Boolean).join(' ');

  const captureSeekPreviewFrame = useCallback((element: HTMLVideoElement) => {
    if (!scrubbingRef.current || !element.videoWidth || !element.videoHeight) return;
    try {
      const canvas = seekPreviewCanvasRef.current || document.createElement('canvas');
      seekPreviewCanvasRef.current = canvas;
      const previewWidth = Math.min(192, element.videoWidth);
      const previewHeight = Math.max(1, Math.round(previewWidth * (element.videoHeight / element.videoWidth)));
      canvas.width = previewWidth;
      canvas.height = previewHeight;
      const context = canvas.getContext('2d');
      if (!context) return;
      context.drawImage(element, 0, 0, previewWidth, previewHeight);
      setSeekPreviewFrame(canvas.toDataURL('image/jpeg', 0.72));
    } catch (_) {
      // Streams without a readable video frame still retain the time preview.
      setSeekPreviewFrame('');
    }
  }, []);

  const clearSeekPreview = useCallback(() => {
    scrubbingRef.current = false;
    seekPreviewRef.current = null;
    setSeekPreview(null);
    setSeekPreviewFrame('');
  }, []);

  useEffect(() => {
    clearSeekPreview();
  }, [clearSeekPreview, sourceSrc]);

  const setVideoMediaSessionAction = useCallback((action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch (_) {
      // Browsers may expose only a subset of Media Session actions.
    }
  }, []);

  const setVideoMediaSessionPlaybackState = useCallback((isPlaying: boolean) => {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = video.knownUnplayable ? 'none' : (isPlaying ? 'playing' : 'paused');
    } catch (_) {
      // Media Session support is uneven; ignore per-browser failures.
    }
  }, [video.knownUnplayable]);

  const setVideoMediaSessionPosition = useCallback((position = videoRef.current?.currentTime ?? 0) => {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || video.knownUnplayable) return;
    const total = videoRef.current?.duration || video.duration || 0;
    if (!Number.isFinite(total) || total <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: total,
        playbackRate,
        position: Math.max(0, Math.min(total, position || 0)),
      });
    } catch (_) {
      // Media Session support is uneven; ignore per-browser failures.
    }
  }, [playbackRate, video.duration, video.knownUnplayable]);

  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((message: string) => {
    setToast(message);
    // Own the timer: unmount cleanup cancels it, and a rapid second toast
    // must not be cleared early by the first toast's pending callback.
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast('');
    }, 900);
  }, []);

  const clearControlsTimer = useCallback(() => {
    if (controlsTimerRef.current !== null) {
      window.clearTimeout(controlsTimerRef.current);
      controlsTimerRef.current = null;
    }
  }, []);

  const clearStillWatchingTimer = useCallback(() => {
    if (stillWatchingTimerRef.current !== null) {
      window.clearTimeout(stillWatchingTimerRef.current);
      stillWatchingTimerRef.current = null;
    }
  }, []);

  const noteStillWatchingActivity = useCallback(() => {
    const now = Date.now();
    const last = lastStillWatchingActivityRef.current;
    if (last !== null && now - last < 1000) return;
    lastStillWatchingActivityRef.current = now;
    setStillWatchingActivity((activity) => activity + 1);
  }, []);

  const scheduleControlsHide = useCallback(() => {
    clearControlsTimer();
    if (!playing || menuOpen || episodesOpen || subtitleSearchOpen || error || showNext || stillWatchingPrompt) return;
    controlsTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
      controlsTimerRef.current = null;
    }, 2200);
  }, [clearControlsTimer, episodesOpen, error, menuOpen, playing, showNext, stillWatchingPrompt, subtitleSearchOpen]);

  const revealVideoControls = useCallback(() => {
    if (playing) noteStillWatchingActivity();
    setControlsVisible(true);
    scheduleControlsHide();
  }, [noteStillWatchingActivity, playing, scheduleControlsHide]);

  const changeVolume = useCallback((nextVolume: number) => {
    noteStillWatchingActivity();
    const next = Math.max(0, Math.min(1, nextVolume));
    setVolume(next);
    setMuted(next <= 0);
  }, [noteStillWatchingActivity]);

  useEffect(() => {
    hlsFailedRef.current = false;
    directFallbackTriedRef.current = false;
  }, [video.hlsSrc, video.key]);

  useEffect(() => {
    if (!hasHls && sourceMode === 'hls') setSourceMode('direct');
  }, [hasHls, sourceMode]);

  useEffect(() => {
    const controller = new AbortController();
    fetchSubtitles(video.subtitleBase, controller.signal).then(setSubtitles).catch(() => setSubtitles([]));
    if (hasHls) {
      fetchAudioTracks(video.audioTrackBase, controller.signal).then(setAudioTracks).catch(() => setAudioTracks([]));
    } else {
      setAudioTracks([]);
    }
    return () => controller.abort();
  }, [hasHls, video.audioTrackBase, video.subtitleBase]);

  // PGS (image-based) tracks can't ride a <track> element — the browser has
  // no WebVTT equivalent. libpgs renders the .sup onto its own canvas over
  // the video, synced off the element's timeupdate, so it works in direct
  // and HLS mode alike.
  const pgsTrackActive = isPgsTrack(activeSubtitle);
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !pgsTrackActive || !activeSubtitle) return undefined;
    let disposed = false;
    let instance: { dispose: () => void } | null = null;
    setSubtitleLoadStatus('Preparing captions…');
    attachPgs(el, activeSubtitle)
      .then((renderer) => {
        if (disposed) {
          renderer?.dispose();
          return;
        }
        instance = renderer;
        if (!renderer) {
          setSubtitleLoadStatus('Image subtitles are not supported in this browser.');
          return;
        }
        return renderer.ready.then(() => {
          if (!disposed) setSubtitleLoadStatus('');
        });
      })
      .catch(() => {
        if (!disposed) setSubtitleLoadStatus('Captions could not load.');
      });
    return () => {
      disposed = true;
      instance?.dispose();
    };
  }, [activeSubtitle, pgsTrackActive]);

  useEffect(() => {
    // PGS tracks resolve through the libpgs canvas renderer above, not the
    // blob-URL <track> flow.
    if (pgsTrackActive) return undefined;
    if (!activeSubtitle) {
      setResolvedSubtitle(null);
      setSubtitleLoadStatus('');
      return undefined;
    }
    if (activeSubtitle.url.startsWith('blob:')) {
      setResolvedSubtitle({ id: activeSubtitle.id, url: activeSubtitle.url });
      setSubtitleLoadStatus('');
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;
    let objectUrl = '';
    const load = async () => {
      let attempts = 0;
      setResolvedSubtitle(null);
      setSubtitleLoadStatus('Preparing captions…');
      while (!cancelled) {
        try {
          const response = await fetch(activeSubtitle.url, { signal: controller.signal });
          if (response.ok) {
            const body = await response.blob();
            if (!body.size) throw new Error('Subtitle file is empty');
            // A prior retry attempt's blob must be freed before replacing it,
            // otherwise every 429/503 round pins another copy of the track.
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            objectUrl = URL.createObjectURL(new Blob([body], { type: 'text/vtt' }));
            if (!cancelled) {
              setResolvedSubtitle({ id: activeSubtitle.id, url: objectUrl });
              setSubtitleLoadStatus('');
            } else {
              // Loop exit after unmount: the cleanup already ran and revoked
              // nothing for this URL — revoke here so the blob isn't pinned.
              URL.revokeObjectURL(objectUrl);
            }
            return;
          }
          if (response.status === 429 || response.status === 503) {
            attempts += 1;
            setSubtitleLoadStatus(`Preparing captions… retrying automatically (${attempts}).`);
            await new Promise<void>((resolve) => window.setTimeout(resolve, retryDelayMs(response)));
            continue;
          }
          throw new Error(`Captions could not load (${response.status}).`);
        } catch (err) {
          if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
          setSubtitleLoadStatus(err instanceof Error ? err.message : 'Captions could not load.');
          return;
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [activeSubtitle, pgsTrackActive]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return undefined;
    pauseBufferCleanupRef.current?.();
    pauseBufferCleanupRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    if (video.knownUnplayable) {
      el.removeAttribute('src');
      return undefined;
    }
    const savedTime = el.currentTime || 0;
    let cancelled = false;
    if (sourceMode === 'hls' && hasHls) {
      hlsLoadingRef.current = true;
      attachHls(el, sourceSrc, video.directSrc, () => {
        if (!cancelled) {
          hlsLoadingRef.current = false;
          hlsFailedRef.current = true;
          if (directFallbackTriedRef.current) {
            setError('Browser playback could not start. Try VLC.');
            showToast('HLS playback failed.');
          } else {
            setSourceMode('direct');
            setError('');
            showToast('HLS failed. Using direct stream.');
          }
        }
      }, savedTime).then((instance) => {
        if (cancelled) {
          instance?.destroy();
          return;
        }
        hlsRef.current = instance;
        if (instance) {
          pauseBufferCleanupRef.current = enablePauseBuffering(el, instance, 30);
        }
        hlsLoadingRef.current = false;
        if (savedTime > 0 && Number.isFinite(savedTime)) {
          try { el.currentTime = savedTime; } catch (_) { /* ignore invalid seek */ }
        }
      });
    } else if (video.directSrc) {
      hlsLoadingRef.current = false;
      el.src = video.directSrc;
      if (savedTime > 0 && Number.isFinite(savedTime)) {
        try { el.currentTime = savedTime; } catch (_) { /* ignore invalid seek */ }
      }
    }
    return () => {
      cancelled = true;
      hlsLoadingRef.current = false;
      pauseBufferCleanupRef.current?.();
      pauseBufferCleanupRef.current = null;
      hlsRef.current?.destroy();
      hlsRef.current = null;
    };
  }, [hasHls, playbackAttempt, showToast, sourceMode, sourceSrc, video.directSrc, video.knownUnplayable]);

  useEffect(() => () => {
    // Cancel a pending toast so its setToast can't fire into a dead component.
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => setFullscreen(document.fullscreenElement === shellRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    if (!playing || menuOpen || episodesOpen || subtitleSearchOpen || shortcutsOpen || error || showNext || stillWatchingPrompt) {
      clearControlsTimer();
      setControlsVisible(true);
      return undefined;
    }
    scheduleControlsHide();
    return clearControlsTimer;
  }, [clearControlsTimer, episodesOpen, error, menuOpen, playing, scheduleControlsHide, shortcutsOpen, showNext, stillWatchingPrompt, subtitleSearchOpen]);

  useEffect(() => {
    clearStillWatchingTimer();
    if (!playing || error || showNext || stillWatchingPrompt || video.knownUnplayable) {
      return undefined;
    }
    stillWatchingTimerRef.current = window.setTimeout(() => {
      const el = videoRef.current;
      if (!el || el.ended || video.knownUnplayable) return;
      el.pause();
      setPlaying(false);
      setMenuOpen(false);
      setStillWatchingPrompt(true);
      setControlsVisible(true);
      setVideoMediaSessionPlaybackState(false);
      stillWatchingTimerRef.current = null;
    }, STILL_WATCHING_TIMEOUT_MS);
    return clearStillWatchingTimer;
  }, [
    clearStillWatchingTimer,
    error,
    menuOpen,
    playing,
    setVideoMediaSessionPlaybackState,
    showNext,
    stillWatchingActivity,
    stillWatchingPrompt,
    video.knownUnplayable,
  ]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.volume = volume;
    el.muted = muted;
  }, [muted, sourceSrc, volume]);

  useEffect(() => {
    continueSessionStartedRef.current = Date.now();
  }, [video.key]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    el.playbackRate = playbackRate;
  }, [playbackRate, sourceSrc]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    // TextTrack does not standardise an ``id`` property from the <track>
    // element, so map our React-rendered tracks through their data attribute.
    // Retain the id fallback for tracks inserted by HLS.js.
    const applyMode = () => {
      const rendered = new Set<TextTrack>();
      el.querySelectorAll<HTMLTrackElement>('track[data-subtitle-id]').forEach((element) => {
        // jsdom does not implement HTMLTrackElement.track; real browsers do.
        const textTrack = element.track;
        if (!textTrack) return;
        rendered.add(textTrack);
        textTrack.mode = activeSub && element.dataset.subtitleId === activeSub ? 'showing' : 'disabled';
      });
      Array.from(el.textTracks || []).forEach((track) => {
        if (rendered.has(track)) return;
        const hlsTrack = track as TextTrack & { id?: string };
        track.mode = activeSub && hlsTrack.id === activeSub ? 'showing' : 'disabled';
      });
    };
    applyMode();
    // Re-apply when HLS.js or the browser adds/recreates tracks after a
    // source change — without this, tracks that appear after the initial
    // applyMode call stay in their default 'disabled' mode.
    const textTracks = el.textTracks;
    if (
      typeof textTracks?.addEventListener !== 'function'
      || typeof textTracks?.removeEventListener !== 'function'
    ) {
      return;
    }
    textTracks.addEventListener('addtrack', applyMode);
    return () => textTracks.removeEventListener('addtrack', applyMode);
  }, [activeSub, playableSubtitle, sourceSrc]);

  // Safari/WebKit occasionally stops painting cues after a pause/resume or
  // seek even though the track is still in 'showing' mode (the captions
  // button stays "on" while nothing renders). Kicking the track mode
  // re-registers it with the renderer. Detect the stall by watching for
  // playback with an active selection but zero active cues.
  useEffect(() => {
    if (!activeSub) return undefined;
    const el = videoRef.current;
    if (!el) return undefined;
    let lastKick = 0;
    const onTime = () => {
      if (el.paused || el.readyState < 2) return;
      const track = Array.from(el.textTracks || []).find((t) => t.mode === 'showing');
      if (!track || (track.cues !== null && track.cues.length === 0)) return;
      if (!track.activeCues || track.activeCues.length > 0) return;
      const now = Date.now();
      // Seek flash: within ~600ms of a seek the cue list legitimately lags.
      if (now - lastKick < 1000) return;
      lastKick = now;
      track.mode = 'hidden';
      track.mode = 'showing';
    };
    el.addEventListener('timeupdate', onTime);
    return () => el.removeEventListener('timeupdate', onTime);
  }, [activeSub, sourceSrc]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const mediaEl = el;
    let restored = false;
    let lastSave = 0;
    let lastServerSave = 0;
    let completed = false;
    let cancelled = false;
    let restoredPosition = 0;
    let serverResume: { pos: number; dur: number; t: number; title: string } | null = null;
    let serverChecked = !serverSyncEnabled;
    let serverResumePending = serverSyncEnabled;
    pendingServerResumeRef.current = serverSyncEnabled;
    pendingResumeMaxPositionRef.current = 0;
    const readLocalResume = () => {
      try {
        const data = JSON.parse(localStorage.getItem('td:cw') || '{}') || {};
        const entry = data[video.resumeKey] || null;
        return isContinueSuppressed(video.resumeKey, entry) ? null : entry;
      } catch (_) {
        return null;
      }
    };
    const persistServerResume = (entry: { pos: number; dur: number; t: number; title: string }) => {
      try {
        const data = JSON.parse(localStorage.getItem('td:cw') || '{}') || {};
        const local = data[video.resumeKey];
        if (!local || (entry.t || 0) > (local.t || 0)) {
          data[video.resumeKey] = entry;
          localStorage.setItem('td:cw', JSON.stringify(data));
        }
      } catch (_) {
        // Local resume state is best-effort only.
      }
    };
    const validResume = (entry: { pos?: number; dur?: number } | null, duration: number) => (
      Boolean(entry && entry.pos && entry.pos > 0 && entry.pos < duration * 0.95)
    );
    const bestResume = () => {
      const local = readLocalResume();
      if (serverResume && (!local || (serverResume.t || 0) > (local.t || 0))) return serverResume;
      return local;
    };
    const loadResume = () => {
      if (restored || !el.duration) return;
      const local = readLocalResume();
      if (serverSyncEnabled && !serverChecked && !local) return;
      const entry = bestResume();
      restored = true;
      if (validResume(entry, el.duration)) {
        el.currentTime = entry.pos;
        restoredPosition = entry.pos || 0;
      }
    };
    if (serverSyncEnabled) {
      void fetchContinueMap()
        .then((map) => {
          if (cancelled) return;
          const serverEntry = map[video.resumeKey] || null;
          const entry = isContinueSuppressed(video.resumeKey, serverEntry) ? null : serverEntry;
          serverResume = entry;
          serverChecked = true;
          serverResumePending = false;
          pendingServerResumeRef.current = false;
          if (completed) return;
          const pendingPlaybackPosition = pendingResumeMaxPositionRef.current;
          const serverWouldJumpBack = Boolean(entry && pendingPlaybackPosition > 0 && entry.pos < pendingPlaybackPosition - 2);
          if (serverWouldJumpBack) {
            saveResume(true);
            return;
          }
          const localBeforeServerPersist = readLocalResume();
          if (entry) persistServerResume(entry);
          if (entry && el.duration && validResume(entry, el.duration)) {
            const serverIsNewer = !localBeforeServerPersist || (entry.t || 0) > (localBeforeServerPersist.t || 0);
            if (!restored || serverIsNewer) {
              el.currentTime = entry.pos;
              restoredPosition = entry.pos || 0;
              restored = true;
            }
          }
          loadResume();
        })
        .catch(() => {
          if (cancelled) return;
          serverChecked = true;
          serverResumePending = false;
          pendingServerResumeRef.current = false;
          loadResume();
        });
    }
    function saveResume(force = false, endedPlayback = false) {
      if (!mediaEl.duration || !Number.isFinite(mediaEl.duration)) return;
      const now = Date.now();
      if (!force && now - lastSave < 5000) return;
      lastSave = now;
      const pct = endedPlayback ? 1 : mediaEl.currentTime / mediaEl.duration;
      if (serverResumePending && pct < 0.95) {
        const currentPosition = mediaEl.currentTime || 0;
        pendingResumeMaxPositionRef.current = Math.max(pendingResumeMaxPositionRef.current, currentPosition);
        const pendingProgressed = Math.max(pendingResumeMaxPositionRef.current, currentPosition) > restoredPosition + 2;
        if (!(force && pct >= 0.02 && pendingProgressed)) return;
      }
      try {
        const data = JSON.parse(localStorage.getItem('td:cw') || '{}') || {};
        if (pct >= 0.95 || pct < 0.02) {
          delete data[video.resumeKey];
        } else {
          data[video.resumeKey] = {
            pos: mediaEl.currentTime,
            dur: mediaEl.duration,
            t: now,
            title: video.title,
            // Persist the TRUE session start so a stale device's later sync
            // can't masquerade as a new session and slip past the tombstone.
            startedAt: continueSessionStartedRef.current,
            variantKey: video.variantKey,
          };
        }
        localStorage.setItem('td:cw', JSON.stringify(data));
      } catch (_) {
        // Ignore quota/private-mode failures.
      }
      if (pct >= 0.95) {
        if (!completed) {
          completed = true;
          markLocallyWatched(video.resumeKey);
          void deleteContinueEntry(video.resumeKey).catch(() => undefined);
          void recordWatchHistory(video.resumeKey, video.title).catch(() => undefined);
        }
      } else if (pct >= 0.02) {
        const shouldSync = force || now - lastServerSave > 30000;
        if (shouldSync) {
          lastServerSave = now;
          void saveContinueEntry(video.resumeKey, {
            pos: Math.floor(mediaEl.currentTime),
            dur: Math.floor(mediaEl.duration),
            t: now,
            title: video.title,
            startedAt: continueSessionStartedRef.current,
            variantKey: video.variantKey,
          }).catch(() => undefined);
        }
      } else if (force) {
        void deleteContinueEntry(video.resumeKey).catch(() => undefined);
      }
    }
    // Throttle React state to whole-second changes — timeupdate fires
    // ~4×/s and each set re-renders this whole player shell.
    let lastTickTime = -1;
    let lastTickDuration = 0;
    const onTime = () => {
      const time = el.currentTime || 0;
      const dur = el.duration || video.duration || 0;
      if (serverResumePending) pendingResumeMaxPositionRef.current = Math.max(pendingResumeMaxPositionRef.current, time);
      if (Math.floor(time) !== Math.floor(lastTickTime) || dur !== lastTickDuration) {
        lastTickTime = time;
        lastTickDuration = dur;
        setCurrentTime(time);
        setDuration(dur);
        setVideoMediaSessionPosition(time);
      }
      saveResume();
    };
    const onLoaded = () => {
      setDuration(el.duration || video.duration || 0);
      setVideoMediaSessionPosition(el.currentTime || 0);
      loadResume();
    };
    const onEnded = () => {
      saveResume(true, true);
      setPlaying(false);
      setVideoMediaSessionPlaybackState(false);
      if (video.nextEpisode) setShowNext(true);
    };
    const onError = () => {
      if (sourceMode === 'direct' && hasHls && !hlsFailedRef.current) {
        // Browsers can emit a second error while React is applying the HLS
        // fallback. The first event already owns that transition; consuming
        // its duplicate keeps a recoverable source change from becoming a
        // terminal VLC-only error.
        if (!directFallbackTriedRef.current) {
          directFallbackTriedRef.current = true;
          setSourceMode('hls');
          setError('');
        }
        return;
      }
      // hls.js reports fatal playback conditions through its own event
      // callback. During attachment (or while an hls.js instance owns MSE),
      // native media errors are transitional and must not race that callback
      // into displaying the terminal overlay.
      if (sourceMode === 'hls' && hasHls && (hlsLoadingRef.current || hlsRef.current)) {
        return;
      }
      // Native HLS (Safari) reports failures through the media element rather
      // than hls.js, so it never reaches attachHls's fatal-error callback.
      // Return to a known-good direct source when HLS was manually selected.
      if (sourceMode === 'hls' && hasHls && !directFallbackTriedRef.current) {
        directFallbackTriedRef.current = true;
        hlsFailedRef.current = true;
        setSourceMode('direct');
        setError('');
        showToast('HLS failed. Using direct stream.');
        return;
      }
      setPlaying(false);
      setVideoMediaSessionPlaybackState(false);
      setError('Browser playback failed. Try VLC or download the file.');
    };
    const onPlay = () => {
      setPlaying(true);
      setVideoMediaSessionPlaybackState(true);
      setVideoMediaSessionPosition(el.currentTime || 0);
      // WebKit can drop cue painting across a pause/resume while the track
      // still reports 'showing'. Flipping the mode re-registers the renderer
      // so captions keep displaying after play resumes. With captions off
      // no track is 'showing', so this is a no-op.
      Array.from(el.textTracks || []).forEach((track) => {
        if (track.mode !== 'showing') return;
        track.mode = 'hidden';
        track.mode = 'showing';
      });
    };
    const onPause = () => {
      setPlaying(false);
      setVideoMediaSessionPlaybackState(false);
      setVideoMediaSessionPosition(el.currentTime || 0);
    };
    const onSeeked = () => captureSeekPreviewFrame(el);
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('loadedmetadata', onLoaded);
    el.addEventListener('durationchange', onLoaded);
    el.addEventListener('play', onPlay);
    el.addEventListener('pause', onPause);
    el.addEventListener('seeked', onSeeked);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);
    const onBeforeUnload = () => saveResume(true);
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('loadedmetadata', onLoaded);
      el.removeEventListener('durationchange', onLoaded);
      el.removeEventListener('play', onPlay);
      el.removeEventListener('pause', onPause);
      el.removeEventListener('seeked', onSeeked);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
      window.removeEventListener('beforeunload', onBeforeUnload);
      pauseBufferCleanupRef.current?.();
      pauseBufferCleanupRef.current = null;
      cancelled = true;
      pendingServerResumeRef.current = false;
      saveResume(true);
    };
  }, [captureSeekPreviewFrame, hasHls, playbackAttempt, serverSyncEnabled, setVideoMediaSessionPlaybackState, setVideoMediaSessionPosition, sourceMode, sourceSrc, video]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || video.knownUnplayable) return undefined;
    let shown = false;
    let everDecoded = false;
    let stallTimer: number | null = null;
    const clearStallTimer = () => {
      if (stallTimer !== null) {
        window.clearInterval(stallTimer);
        stallTimer = null;
      }
    };
    const markDecoded = () => {
      if (el.videoWidth > 0) everDecoded = true;
    };
    const showDecodeError = () => {
      if (shown || everDecoded) return;
      shown = true;
      if (sourceMode === 'direct' && hasHls && !hlsFailedRef.current && !directFallbackTriedRef.current) {
        directFallbackTriedRef.current = true;
        setSourceMode('hls');
        showToast('Using compatible playback.');
        return;
      }
      setPlaying(false);
      setVideoMediaSessionPlaybackState(false);
      setError('Browser playback started but no video frames decoded. Try VLC or download the file.');
    };
    const onPlaying = () => {
      clearStallTimer();
      let stallTicks = 0;
      let ticks = 0;
      stallTimer = window.setInterval(() => {
        if (shown || everDecoded) {
          clearStallTimer();
          return;
        }
        if (!el.paused && el.currentTime > 1 && el.videoWidth === 0) {
          stallTicks += 1;
          if (stallTicks >= 4) showDecodeError();
        } else {
          stallTicks = 0;
        }
        ticks += 1;
        if (ticks > 15) clearStallTimer();
      }, 1000);
    };
    ['loadedmetadata', 'loadeddata', 'playing', 'timeupdate'].forEach((eventName) => {
      el.addEventListener(eventName, markDecoded);
    });
    el.addEventListener('playing', onPlaying);
    return () => {
      clearStallTimer();
      ['loadedmetadata', 'loadeddata', 'playing', 'timeupdate'].forEach((eventName) => {
        el.removeEventListener(eventName, markDecoded);
      });
      el.removeEventListener('playing', onPlaying);
    };
  }, [hasHls, setVideoMediaSessionPlaybackState, showToast, sourceMode, sourceSrc, video.knownUnplayable]);

  const playNextEpisode = useCallback(() => {
    const href = video.nextEpisode?.playHref || video.nextEpisode?.classicHref;
    if (href) window.location.href = href;
  }, [video.nextEpisode]);

  useEffect(() => {
    if (!showNext || !video.nextEpisode || !autoplayNext) return;
    setNextCountdown(NEXT_EPISODE_COUNTDOWN_SECONDS);
    const interval = window.setInterval(() => {
      setNextCountdown((current) => {
        if (current <= 1) {
          window.clearInterval(interval);
          playNextEpisode();
          return 0;
        }
        return current - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [autoplayNext, playNextEpisode, showNext, video.nextEpisode]);

  const playVideo = useCallback(() => {
    const el = videoRef.current;
    if (!el || video.knownUnplayable) return;
    setStillWatchingPrompt(false);
    noteStillWatchingActivity();
    setError('');
    setVideoMediaSessionPlaybackState(true);
    const promise = el.play();
    if (promise) {
      promise.catch(() => {
        setPlaying(false);
        setVideoMediaSessionPlaybackState(false);
        setError('Tap play again or try VLC.');
      });
    }
  }, [noteStillWatchingActivity, setVideoMediaSessionPlaybackState, video.knownUnplayable]);

  const pauseVideo = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    clearStillWatchingTimer();
    el.pause();
    setPlaying(false);
    setVideoMediaSessionPlaybackState(false);
  }, [clearStillWatchingTimer, setVideoMediaSessionPlaybackState]);

  const toggleVideo = useCallback(() => {
    const el = videoRef.current;
    if (!el || video.knownUnplayable) return;
    if (el.paused) playVideo();
    else pauseVideo();
  }, [pauseVideo, playVideo, video.knownUnplayable]);

  const seekVideo = useCallback((seconds: number) => {
    const el = videoRef.current;
    if (!el) return;
    noteStillWatchingActivity();
    const next = Math.max(0, Math.min(seconds, duration || video.duration || seconds));
    if (pendingServerResumeRef.current) {
      pendingResumeMaxPositionRef.current = Math.max(pendingResumeMaxPositionRef.current, el.currentTime || 0, next);
    }
    el.currentTime = next;
    setCurrentTime(next);
    setVideoMediaSessionPosition(next);
  }, [duration, noteStillWatchingActivity, setVideoMediaSessionPosition, video.duration]);

  const seekVideoBy = useCallback((delta: number) => {
    const base = videoRef.current?.currentTime ?? currentTime;
    seekVideo(base + delta);
    showToast(delta > 0 ? '+10s' : '-10s');
  }, [currentTime, seekVideo, showToast]);

  // Auto-skip fires once per segment as the playhead crosses its start; the
  // manual buttons stay visible either way (auto-skip removes the wait, not
  // the control). Sits below seekVideo/showToast (TDZ).
  const autoSkipRef = useRef({ intro: false, recap: false });
  useEffect(() => {
    autoSkipRef.current = { intro: false, recap: false };
  }, [video.key]);
  useEffect(() => {
    if (!settings.autoSkipIntro || !playing) return;
    if (hasIntro && !autoSkipRef.current.intro && currentTime >= video.introStart && currentTime < video.introEnd - 0.25) {
      autoSkipRef.current.intro = true;
      seekVideo(video.introEnd);
      showToast('Skipped the intro');
      return;
    }
    if (hasRecap && !autoSkipRef.current.recap && currentTime >= video.recapStart && currentTime < video.recapEnd - 0.25) {
      autoSkipRef.current.recap = true;
      seekVideo(video.recapEnd);
      showToast('Skipped the recap');
    }
  }, [currentTime, hasIntro, hasRecap, playing, seekVideo, settings.autoSkipIntro, showToast, video.introEnd, video.introStart, video.key, video.recapEnd, video.recapStart]);

  // Live refs for the MediaSession effect: its handlers close over volatile
  // callbacks (seekVideoBy depends on currentTime), so registering with the
  // callbacks as deps re-registered every handler on each second-tick —
  // churning the global singleton ~1×/s during playback. The handlers read
  // the refs instead; registration then only depends on payload changes.
  // Must sit below every callback's declaration (TDZ).
  const playNextEpisodeRef = useRef(playNextEpisode);
  const playVideoRef = useRef(playVideo);
  const pauseVideoRef = useRef(pauseVideo);
  const seekVideoRef = useRef(seekVideo);
  const seekVideoByRef = useRef(seekVideoBy);
  playNextEpisodeRef.current = playNextEpisode;
  playVideoRef.current = playVideo;
  pauseVideoRef.current = pauseVideo;
  seekVideoRef.current = seekVideo;
  seekVideoByRef.current = seekVideoBy;

  const replayCurrentVideo = useCallback(() => {
    setShowNext(false);
    seekVideo(0);
    playVideo();
  }, [playVideo, seekVideo]);

  const togglePip = useCallback(() => {
    const el = videoRef.current as (HTMLVideoElement & {
      webkitSupportsPresentationMode?: (mode: string) => boolean;
      webkitSetPresentationMode?: (mode: string) => void;
      webkitPresentationMode?: string;
    }) | null;
    if (!el) return;
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture().catch(() => undefined);
    } else if (document.pictureInPictureEnabled && el.requestPictureInPicture) {
      el.requestPictureInPicture().catch(() => undefined);
    } else if (el.webkitSupportsPresentationMode?.('picture-in-picture') && el.webkitSetPresentationMode) {
      el.webkitSetPresentationMode(el.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    const target = shellRef.current;
    const el = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    const enterNativeFullscreen = () => {
      try { el?.webkitEnterFullscreen?.(); } catch (_) { /* Best-effort Safari fallback. */ }
    };
    if (!target) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    else if (target.requestFullscreen) target.requestFullscreen().catch(enterNativeFullscreen);
    else enterNativeFullscreen();
  }, []);

  const toggleCaptions = useCallback(() => {
    if (!allSubtitles.length) {
      showToast('Captions unavailable');
      return;
    }
    setActiveSub((current) => current ? '' : allSubtitles[0].id);
  }, [allSubtitles, showToast]);

  const switchToAudioTrack = useCallback((index: number) => {
    if (!hasHls) return;
    hlsFailedRef.current = false;
    setAudioIndex(index);
    setSourceMode('hls');
  }, [hasHls]);

  const toggleSourceMode = useCallback(() => {
    if (!hasHls) return;
    if (sourceMode === 'direct') hlsFailedRef.current = false;
    setSourceMode((current) => current === 'direct' ? 'hls' : 'direct');
  }, [hasHls, sourceMode]);

  const retryPlayback = useCallback(() => {
    pauseBufferCleanupRef.current?.();
    pauseBufferCleanupRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    hlsFailedRef.current = false;
    directFallbackTriedRef.current = false;
    setPlaying(false);
    setError('');
    setSourceMode('direct');
    // A failed direct source may already be selected, so make the source
    // effect run again rather than relying on a same-value state update.
    setPlaybackAttempt((attempt) => attempt + 1);
  }, []);

  const shareVideo = useCallback(async () => {
    const data = { title: video.title, url: window.location.href };
    if (navigator.share) {
      try { await navigator.share(data); } catch (_) { return; }
    } else if (navigator.clipboard) {
      await navigator.clipboard.writeText(window.location.href).catch(() => undefined);
      showToast('Link copied');
    }
  }, [showToast, video.title]);

  const loadSubtitleFile = useCallback(async (file: File | null | undefined) => {
    if (!file) return;
    try {
      const track = await subtitleFileToTrack(file, video.resumeKey);
      setCustomSubtitles((current) => {
        current.forEach(revokeSubtitleTrack);
        return [track];
      });
      setActiveSub(track.id);
      setSubtitleUploadStatus(`Loaded "${file.name}" as subtitles.`);
    } catch (err) {
      setSubtitleUploadStatus(err instanceof Error ? err.message : 'Could not load subtitles.');
    }
  }, [video.resumeKey]);

  const findSubtitles = useCallback(async () => {
    setSubtitleSearching(true);
    setSubtitleSearchStatus('');
    try {
      const response = await searchUserSubtitles(video.key);
      setSubtitleResults(response.results);
      setSubtitleSearchStatus(response.results.length ? 'Choose a subtitle to add to this video.' : 'No matching subtitles found.');
    } catch (err) {
      setSubtitleSearchStatus(err instanceof Error ? err.message : 'Could not search subtitles.');
    } finally {
      setSubtitleSearching(false);
    }
  }, [video.key]);

  const attachSubtitle = useCallback(async (result: SubtitleSearchResult) => {
    setSubtitleAttaching(result.id);
    setSubtitleSearchStatus('');
    try {
      const response = await attachUserSubtitle(video.key, result.id);
      const track = subtitleTextToTrack(response.vtt, response.label, response.language);
      setCustomSubtitles((current) => {
        current.forEach(revokeSubtitleTrack);
        return [track];
      });
      setActiveSub(track.id);
      // The search endpoint has already returned subtitle text. Use its blob
      // URL immediately rather than waiting for the embedded-track loader,
      // which is only for server-hosted subtitle URLs.
      setResolvedSubtitle({ id: track.id, url: track.url });
      setSubtitleLoadStatus('');
      setSubtitleResults([]);
      setSubtitleSearchStatus('Loaded temporary subtitles for this session.');
    } catch (err) {
      setSubtitleSearchStatus(err instanceof Error ? err.message : 'Could not add subtitle.');
    } finally {
      setSubtitleAttaching('');
    }
  }, [video.key, video.subtitleBase]);

  const openAirPlay = useCallback(() => {
    const el = videoRef.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null;
    if (el?.webkitShowPlaybackTargetPicker) {
      el.webkitShowPlaybackTargetPicker();
      return;
    }
    showToast('AirPlay unavailable');
  }, [showToast]);

  const keepWatching = useCallback(() => {
    setStillWatchingPrompt(false);
    setControlsVisible(true);
    noteStillWatchingActivity();
    playVideo();
  }, [noteStillWatchingActivity, playVideo]);

  const stayPaused = useCallback(() => {
    setStillWatchingPrompt(false);
    setControlsVisible(true);
  }, []);

  useEffect(() => {
    if (!('mediaSession' in navigator) || video.knownUnplayable) return undefined;
    try {
      if ('MediaMetadata' in window) {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: video.title || '',
          artist: video.mediaKind || '',
          album: video.subtitle || video.metadata.title || '',
          artwork: (video.posterUrl || video.thumbUrl)
            ? [{ src: video.posterUrl || video.thumbUrl, sizes: '512x512', type: 'image/jpeg' }]
            : [],
        });
      }
    } catch (_) {
      // Metadata is optional; controls should still work without it.
    }

    setVideoMediaSessionAction('play', () => playVideoRef.current());
    setVideoMediaSessionAction('pause', () => pauseVideoRef.current());
    setVideoMediaSessionAction('seekto', (details) => {
      if (Number.isFinite(details.seekTime)) seekVideoRef.current(details.seekTime || 0);
    });
    setVideoMediaSessionAction('seekbackward', (details) => seekVideoByRef.current(-(details.seekOffset || 10)));
    setVideoMediaSessionAction('seekforward', (details) => seekVideoByRef.current(details.seekOffset || 10));
    setVideoMediaSessionAction('previoustrack', () => seekVideoRef.current(0));
    setVideoMediaSessionAction('nexttrack', video.nextEpisode ? () => playNextEpisodeRef.current() : null);
    setVideoMediaSessionAction('stop', () => {
      pauseVideoRef.current();
      seekVideoRef.current(0);
    });
    setVideoMediaSessionPlaybackState(false);
    setVideoMediaSessionPosition();

    return () => {
      setVideoMediaSessionAction('play', null);
      setVideoMediaSessionAction('pause', null);
      setVideoMediaSessionAction('seekto', null);
      setVideoMediaSessionAction('seekbackward', null);
      setVideoMediaSessionAction('seekforward', null);
      setVideoMediaSessionAction('previoustrack', null);
      setVideoMediaSessionAction('nexttrack', null);
      setVideoMediaSessionAction('stop', null);
      try {
        navigator.mediaSession.playbackState = 'none';
        navigator.mediaSession.metadata = null;
      } catch (_) {
        // Ignore uneven browser Media Session support.
      }
      window.dispatchEvent(new Event(RESTORE_AUDIO_MEDIA_SESSION_EVENT));
    };
  }, [
    setVideoMediaSessionAction,
    setVideoMediaSessionPlaybackState,
    setVideoMediaSessionPosition,
    video.knownUnplayable,
    video.mediaKind,
    video.metadata.title,
    video.nextEpisode,
    video.posterUrl,
    video.subtitle,
    video.thumbUrl,
    video.title,
  ]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'MediaPlayPause') {
        event.preventDefault();
        toggleVideo();
        return;
      }
      if (event.key === 'MediaPlay') {
        event.preventDefault();
        playVideo();
        return;
      }
      if (event.key === 'MediaPause' || event.key === 'MediaStop') {
        event.preventDefault();
        pauseVideo();
        return;
      }
      if (event.key === 'MediaTrackNext') {
        event.preventDefault();
        playNextEpisode();
        return;
      }
      if (event.key === 'MediaTrackPrevious') {
        event.preventDefault();
        seekVideo(0);
        return;
      }

      // The shortcuts overlay is modal: it owns the keyboard before the
      // focus-target guard, so Escape dismisses it even when the closed
      // focus rests on its own Close button.
      if (shortcutsOpen) {
        event.preventDefault();
        setShortcutsOpen(false);
        return;
      }

      const target = event.target as HTMLElement | null;
      const tagName = target?.tagName;
      if (target?.isContentEditable || tagName === 'INPUT' || tagName === 'SELECT' || tagName === 'TEXTAREA' || tagName === 'BUTTON') {
        return;
      }
      noteStillWatchingActivity();
      if (!settings.keyboardShortcuts) return;
      if (event.key === ' ' || event.key.toLowerCase() === 'k') {
        event.preventDefault();
        toggleVideo();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        seekVideoBy(-5);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        seekVideoBy(5);
      } else if (event.key.toLowerCase() === 'j') {
        event.preventDefault();
        seekVideoBy(-10);
      } else if (event.key.toLowerCase() === 'l') {
        event.preventDefault();
        seekVideoBy(10);
      } else if (event.key.toLowerCase() === 'c') {
        event.preventDefault();
        toggleCaptions();
      } else if (event.key.toLowerCase() === 'm') {
        event.preventDefault();
        setMuted((isMuted) => !isMuted);
      } else if (event.key.toLowerCase() === 'f') {
        event.preventDefault();
        toggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [noteStillWatchingActivity, pauseVideo, playNextEpisode, playVideo, seekVideo, seekVideoBy, settings.keyboardShortcuts, shortcutsOpen, toggleCaptions, toggleFullscreen, toggleVideo]);

  useEffect(() => () => {
    if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
  }, []);

  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    revealVideoControls();
    if (isVideoChromeTarget(event.target)) {
      gestureRef.current = { ...gestureRef.current, active: false };
      return;
    }
    const touch = event.touches[0];
    const now = Date.now();
    const last = gestureRef.current.lastTap;
    const rect = event.currentTarget.getBoundingClientRect();
    if (now - last < 280) {
      const delta = touch.clientX < rect.left + rect.width / 2 ? -10 : 10;
      seekVideo((videoRef.current?.currentTime || 0) + delta);
      showToast(delta > 0 ? '+10s' : '-10s');
    }
    gestureRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      t: now,
      moved: false,
      lastTap: now,
      active: true,
      volumeStart: volume,
      brightnessStart: brightness,
    };
  };

  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const start = gestureRef.current;
    if (!start.active) return;
    const touch = event.touches[0];
    const dy = start.y - touch.clientY;
    const rect = event.currentTarget.getBoundingClientRect();
    if (Math.abs(dy) > 36) {
      start.moved = true;
      if (start.x > rect.left + rect.width / 2) {
        const next = Math.max(0, Math.min(1, start.volumeStart + dy / 500));
        changeVolume(next);
        showToast(`Volume ${Math.round(next * 100)}%`);
      } else {
        const next = Math.max(0.45, Math.min(1, start.brightnessStart + dy / 650));
        setBrightness(next);
        showToast(`Brightness ${Math.round(next * 100)}%`);
      }
    }
  };

  const onTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    const start = gestureRef.current;
    if (!start.active) return;
    start.active = false;
    if (start.moved) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - start.x;
    if (Math.abs(dx) > 60) {
      const delta = Math.round(dx / 6);
      seekVideo((videoRef.current?.currentTime || 0) + delta);
      showToast(delta > 0 ? `+${delta}s` : `${delta}s`);
    }
  };

  const onShellClick = (event: MouseEvent<HTMLDivElement>) => {
    revealVideoControls();
    if (event.defaultPrevented || event.detail > 1 || isVideoChromeTarget(event.target)) return;
    if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      toggleVideo();
    }, 280);
  };

  const onShellDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    revealVideoControls();
    if (event.defaultPrevented || isVideoChromeTarget(event.target)) return;
    event.preventDefault();
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const delta = event.clientX < rect.left + rect.width / 2 ? -10 : 10;
    seekVideoBy(delta);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
  };

  const onDropSubtitle = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    void loadSubtitleFile(event.dataTransfer.files?.[0]);
  };

  useEffect(() => {
    if (!serverSyncEnabled || !video.resumeKey) return undefined;
    let cancelled = false;
    const MIN_AHEAD = 30; // seconds another device must lead by to prompt
    const check = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const map = await fetchContinueMap();
        if (cancelled) return;
        const entry = map[video.resumeKey];
        if (!entry || isContinueSuppressed(video.resumeKey, entry)) return;
        // Only a *different* device is a handoff — don't prompt about ourselves.
        if (entry.deviceId && entry.deviceId === getDeviceId()) return;
        const el = videoRef.current;
        const here = el?.currentTime || 0;
        const dur = el?.duration || video.duration || entry.dur || 0;
        if (entry.pos > here + MIN_AHEAD && (!dur || entry.pos < dur * 0.95)) {
          setHandoff({ pos: Math.floor(entry.pos), label: entry.deviceLabel || '' });
        }
      } catch (_) {
        // best-effort handoff
      }
    };
    const onVis = () => { if (document.visibilityState === 'visible') void check(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onVis);
    };
  }, [serverSyncEnabled, video.resumeKey, video.duration]);

  const applyHandoff = () => {
    const el = videoRef.current;
    if (el && handoff) {
      el.currentTime = handoff.pos;
      setCurrentTime(handoff.pos);
    }
    setHandoff(null);
  };

  return (
    <main className="video-main">
      <section className="video-titlebar">
        <div>
          <p className="eyebrow">{video.quality || 'Video'}</p>
          <h1 dir="auto">{video.title}</h1>
          {displaySubtitle && <p>{displaySubtitle}</p>}
          <div className="video-titlebar-actions">
            <RatingControls messageId={video.messageId || video.itemId} />
            {onToggleSaved && (
              <button
                type="button"
                className={savedIds?.has(video.likeId ?? video.itemId) ? 'secondary-action saved-action' : 'secondary-action'}
                onClick={() => onToggleSaved(video.likeId ?? video.itemId)}
                aria-label={savedIds?.has(video.likeId ?? video.itemId) ? 'Remove from watchlist' : 'Add to watchlist'}
              >
                {savedIds?.has(video.likeId ?? video.itemId) ? <CheckIcon /> : <BookmarkIcon />}
                <span>{savedIds?.has(video.likeId ?? video.itemId) ? 'Saved' : 'Save'}</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {handoff && (
        <div className="handoff-banner" role="status">
          <span>
            Resume from {formatClock(handoff.pos)}
            {handoff.label ? ` · watched on ${handoff.label}` : ''}
          </span>
          <div className="handoff-actions">
            <button type="button" className="handoff-resume" onClick={applyHandoff}>Resume</button>
            <button type="button" className="handoff-dismiss" onClick={() => setHandoff(null)}>Dismiss</button>
          </div>
        </div>
      )}

      <section
        className={shellClass}
        ref={shellRef}
        onPointerMove={revealVideoControls}
        onFocusCapture={revealVideoControls}
        onClick={onShellClick}
        onDoubleClick={onShellDoubleClick}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onDragOver={onDragOver}
        onDrop={onDropSubtitle}
      >
        <input
          ref={subInputRef}
          type="file"
          accept=".srt,.vtt,text/vtt"
          hidden
          onChange={(event) => {
            void loadSubtitleFile(event.currentTarget.files?.[0]);
            event.currentTarget.value = '';
          }}
        />
        <video
          ref={videoRef}
          poster={video.backdropUrl || video.posterUrl}
          playsInline
          preload="metadata"
        >
          {playableSubtitle && !isPgsTrack(playableSubtitle) && (
            <track
              key={playableSubtitle.id}
              id={playableSubtitle.id}
              data-subtitle-id={playableSubtitle.id}
              kind="subtitles"
              src={playableSubtitle.url}
              srcLang={playableSubtitle.language || 'und'}
              label={playableSubtitle.label || playableSubtitle.language || 'Subtitles'}
              default
            />
          )}
        </video>
        <div className="video-brightness-overlay" style={{ opacity: Math.max(0, 1 - brightness) }} />

        <div className="video-topbar">
          <div className="video-topbar-copy">
            <strong dir="auto">{video.title}</strong>
            {displaySubtitle && <span>{displaySubtitle}</span>}
          </div>
          <div className="video-topbar-side">
            <div className="video-topbar-badges" aria-label="Playback state">
              <span>{sourceMode === 'hls' ? 'HLS' : 'Direct'}</span>
              {video.quality && <span>{video.quality}</span>}
              {activeSubtitle && <span>{subtitleLoadStatus ? 'Captions loading' : activeSubtitle.label || activeSubtitle.language || 'Captions'}</span>}
              {activeChapter && <span>{activeChapter.title}</span>}
            </div>
            <a className="video-topbar-vlc" href={vlcHref} aria-label="Open in VLC" title="Open in VLC">
              VLC
            </a>
          </div>
        </div>

        {toast && <div className="gesture-toast">{toast}</div>}

        {shortcutsOpen && (
          <div
            className="shortcuts-overlay"
            role="dialog"
            aria-modal="true"
            aria-label="Keyboard shortcuts"
            onClick={() => setShortcutsOpen(false)}
          >
            <div className="shortcuts-panel" onClick={(event) => event.stopPropagation()}>
              <header>
                <h2>Keyboard shortcuts</h2>
                <Button type="button" variant="ghost" size="icon" className="icon-button" onClick={() => setShortcutsOpen(false)} aria-label="Close shortcuts">
                  <XIcon />
                </Button>
              </header>
              <dl className="shortcuts-list">
                {[
                  ['Space / K', 'Play or pause'],
                  ['J / L', 'Back / forward 10 seconds'],
                  ['← / →', 'Seek 5 seconds'],
                  ['M', 'Mute'],
                  ['F', 'Fullscreen'],
                  ['C', 'Captions'],
                  ['Esc', 'Close menus'],
                ].map(([keys, action]) => (
                  <div className="shortcuts-row" key={keys}>
                    <dt>
                      {keys.split(' / ').map((key, index) => (
                        <span key={key}>{index > 0 && ' / '}<kbd>{key}</kbd></span>
                      ))}
                    </dt>
                    <dd>{action}</dd>
                  </div>
                ))}
              </dl>
              <p className="shortcuts-foot">Press any key to dismiss.</p>
            </div>
          </div>
        )}

        {stillWatchingPrompt && (
          <div className="still-watching-overlay" role="dialog" aria-modal="true" aria-labelledby="still-watching-title">
            <div className="still-watching-panel">
              <p className="eyebrow">Playback paused</p>
              <h2 id="still-watching-title">Still watching?</h2>
              <p>We paused the stream to save bandwidth.</p>
              <div className="still-watching-actions">
                <Button type="button" onClick={keepWatching}>
                  <PlayIcon />
                  <span>Keep watching</span>
                </Button>
                <Button type="button" variant="secondary" onClick={stayPaused}>
                  <PauseIcon />
                  <span>Stay paused</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        {(error || video.knownUnplayable) && (
          <div className="video-overlay-message">
            <FilmIcon />
            <strong>This video needs another player</strong>
            <span>{error || 'Open it in VLC or download the file.'}</span>
            <div>
              <Button type="button" variant="secondary" size="sm" onClick={retryPlayback}>Try again</Button>
              <a className="secondary-action" href={vlcHref}>VLC</a>
            </div>
          </div>
        )}

        {showSkipIntro && (
          <Button type="button" variant="secondary" size="sm" className="skip-intro" onClick={() => seekVideo(video.introEnd)}>
            Skip intro
            <SkipForwardIcon />
          </Button>
        )}

        {showSkipRecap && (
          <Button type="button" variant="secondary" size="sm" className="skip-intro skip-recap" onClick={() => seekVideo(video.recapEnd)}>
            Skip recap
            <SkipForwardIcon />
          </Button>
        )}

        {showNext && video.nextEpisode && (
          <NextEpisodePanel
            nextEpisode={video.nextEpisode}
            autoplay={autoplayNext}
            countdown={nextCountdown}
            playHref={video.nextEpisode.playHref || video.nextEpisode.classicHref}
            onReplay={replayCurrentVideo}
            onDismiss={() => setShowNext(false)}
            onToggleAutoplay={() => setAutoplayNext((enabled) => !enabled)}
          />
        )}

        {episodesOpen && video.episodeNavigator && (
          <EpisodeNavigatorSheet navigator={video.episodeNavigator} container={shellRef.current} onClose={() => setEpisodesOpen(false)} />
        )}
        {subtitleSearchOpen && (
          <SubtitleSearchSheet
            title={video.title}
            results={subtitleResults}
            status={subtitleSearchStatus}
            searching={subtitleSearching}
            attaching={subtitleAttaching}
            onSearch={() => void findSubtitles()}
            onAttach={(result) => void attachSubtitle(result)}
            onClose={() => setSubtitleSearchOpen(false)}
            container={shellRef.current}
          />
        )}

        <div className="video-controls">
          <Button type="button" variant="ghost" size="icon" className="player-play video-play video-control-button" onClick={toggleVideo} aria-label={playing ? 'Pause' : 'Play'}>
            {playing ? <PauseIcon /> : <PlayIcon />}
          </Button>
          <div className="video-time">
            <span>{formatClock(currentTime)}</span>
            <div className="video-scrub-wrap">
              {seekPreview !== null && (
                <output
                  className={seekPreviewFrame ? 'video-seek-preview has-frame' : 'video-seek-preview'}
                  style={{ '--seek-preview-position': `${Math.max(0, Math.min(100, (seekPreview / rangeMax) * 100))}%` } as CSSProperties}
                >
                  {seekPreviewFrame && <img src={seekPreviewFrame} alt="" />}
                  <span>{formatClock(seekPreview)}</span>
                </output>
              )}
              <input
                type="range"
                min="0"
                max={rangeMax}
                value={Math.min(rangeMax, Math.round(currentTime))}
                onFocus={() => {
                  scrubbingRef.current = true;
                  setSeekPreviewFrame('');
                  setSeekPreview(currentTime);
                }}
                onBlur={clearSeekPreview}
                onPointerEnter={(event) => {
                  scrubbingRef.current = true;
                  setSeekPreviewFrame('');
                  const next = previewTimeAtPointer(event.currentTarget, event.clientX, rangeMax);
                  seekPreviewRef.current = next;
                  setSeekPreview(next);
                }}
                onPointerDown={(event) => {
                  scrubbingRef.current = true;
                  scrubDraggingRef.current = true;
                  setSeekPreviewFrame('');
                  const next = previewTimeAtPointer(event.currentTarget, event.clientX, rangeMax);
                  seekPreviewRef.current = next;
                  setSeekPreview(next);
                }}
                onPointerMove={(event) => {
                  const next = previewTimeAtPointer(event.currentTarget, event.clientX, rangeMax);
                  seekPreviewRef.current = next;
                  setSeekPreview(next);
                }}
                onPointerUp={() => {
                  // Commit once per drag instead of per pixel — native seeks
                  // per onChange tick spam HLS fragment requests.
                  scrubDraggingRef.current = false;
                  if (seekPreviewRef.current !== null) seekVideo(seekPreviewRef.current);
                }}
                onPointerCancel={() => {
                  scrubDraggingRef.current = false;
                  seekPreviewRef.current = null;
                  clearSeekPreview();
                }}
                onPointerLeave={clearSeekPreview}
                onChange={(event) => {
                  const next = Number(event.currentTarget.value);
                  seekPreviewRef.current = next;
                  setSeekPreview(next);
                  if (!scrubDraggingRef.current) seekVideo(next); // keyboard arrows
                }}
                aria-label="Playback position"
              />
              {chapters.length > 0 && (
                <div className="video-chapter-markers" aria-hidden="true">
                  {chapters.map((chapter) => (
                    <span
                      key={`${chapter.start}:${chapter.title}`}
                      style={{ left: `${Math.max(0, Math.min(100, (chapter.start / rangeMax) * 100))}%` }}
                    />
                  ))}
                </div>
              )}
            </div>
            <span>{formatClock(duration)}</span>
          </div>
          <Button type="button" variant="ghost" size="icon" className="video-control-button" onClick={() => setMuted((isMuted) => !isMuted)} aria-label={muted ? 'Unmute' : 'Mute'}>
            <VolumeIcon />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={activeSub ? 'video-control-button active' : 'video-control-button'}
            onClick={toggleCaptions}
            disabled={!allSubtitles.length}
            aria-label={activeSub ? 'Turn captions off' : 'Turn captions on'}
          >
            <CaptionsIcon />
          </Button>
          <Button type="button" variant="ghost" size="icon" className="video-control-button video-pip-control" onClick={togglePip} aria-label="Picture in picture">
            <PictureInPictureIcon />
          </Button>
          {settings.keyboardShortcuts && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={shortcutsOpen ? 'video-control-button active' : 'video-control-button'}
              onClick={() => setShortcutsOpen((open) => !open)}
              aria-label="Keyboard shortcuts"
              aria-expanded={shortcutsOpen}
            >
              <InfoIcon />
            </Button>
          )}
          {video.episodeNavigator && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className={episodesOpen ? 'video-control-button active' : 'video-control-button'}
              onClick={() => {
                setMenuOpen(false);
                setEpisodesOpen((open) => !open);
              }}
              aria-label="Browse episodes"
              aria-expanded={episodesOpen}
            >
              <ListIcon />
            </Button>
          )}
          <Button type="button" variant="ghost" size="icon" className="video-control-button" onClick={toggleFullscreen} aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'}>
            <MaximizeIcon />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={menuOpen ? 'video-control-button video-more-control active' : 'video-control-button video-more-control'}
            onClick={() => setMenuOpen((open) => !open)}
            aria-label="More video options"
            aria-expanded={menuOpen}
          >
            <MoreVerticalIcon />
          </Button>
        </div>

        {menuOpen && (
          <div className="video-options-menu" role="menu" aria-label="Video options">
            <div className="video-menu-header" role="presentation">
              <span>Playback</span>
              <small>{playbackRate === 1 ? 'Normal speed' : `${playbackRate}× speed`}</small>
            </div>
            <div className="video-menu-transport" role="group" aria-label="Seek controls">
              <Button type="button" variant="ghost" size="sm" className="video-menu-transport-button" role="menuitem" onClick={() => seekVideoBy(-10)} aria-label="Rewind 10 seconds">
                <SkipBackIcon />
                <span>10 seconds</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" className="video-menu-transport-button" role="menuitem" onClick={() => seekVideoBy(10)} aria-label="Forward 10 seconds">
                <SkipForwardIcon />
                <span>10 seconds</span>
              </Button>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="video-menu-row"
              role="menuitemcheckbox"
              aria-checked={autoplayNext}
              onClick={() => setAutoplayNext((enabled) => !enabled)}
            >
              <span>Autoplay next</span>
              <strong>{autoplayNext ? 'On' : 'Off'}</strong>
            </Button>
            <label className="video-menu-row">
              <span>Captions</span>
              <select value={activeSub} onChange={(event) => setActiveSub(event.currentTarget.value)} disabled={!allSubtitles.length} aria-label="Captions">
                <option value="">Off</option>
                {allSubtitles.map((track) => (
                  <option key={track.id} value={track.id}>{track.label || track.language || track.id}{isPgsTrack(track) ? ' (image)' : ''}</option>
                ))}
              </select>
            </label>
            {subtitleLoadStatus && <div className="video-menu-status" role="status">{subtitleLoadStatus}</div>}
            <label className="video-menu-row video-menu-range">
              <span>Volume</span>
              <input
                type="range"
                min="0"
                max="1"
                step="0.01"
                value={muted ? 0 : volume}
                onChange={(event) => changeVolume(Number(event.currentTarget.value))}
                aria-label="Video volume"
              />
            </label>
            <Button type="button" variant="ghost" size="sm" className="video-menu-row" role="menuitem" onClick={() => subInputRef.current?.click()}>
              <span>Load subtitles</span>
              <strong>SRT/VTT</strong>
            </Button>
            {subtitleUploadStatus && <div className="video-menu-status" role="status">{subtitleUploadStatus}</div>}
            <Button type="button" variant="ghost" size="sm" className="video-menu-row" role="menuitem" onClick={() => { setMenuOpen(false); setSubtitleSearchOpen(true); void findSubtitles(); }} disabled={subtitleSearching}>
              <span>Find subtitles</span>
              <strong>{subtitleSearching ? 'Searching…' : 'Online'}</strong>
            </Button>
            {hasHls && (
              <label className="video-menu-row">
                <span>Audio</span>
                <select
                  value={audioIndex}
                  onChange={(event) => switchToAudioTrack(Number(event.currentTarget.value))}
                  disabled={!selectableAudioTracks.length}
                  aria-label="Audio track"
                >
                  <option value={0}>{defaultAudioTrack?.label || defaultAudioTrack?.language || 'Default'}</option>
                  {selectableAudioTracks.map((track) => (
                    <option key={track.index} value={track.index}>{track.label || track.language || `Track ${track.index + 1}`}</option>
                  ))}
                </select>
              </label>
            )}
            {hasHls && (
              <Button type="button" variant="ghost" size="sm" className="video-menu-row" role="menuitem" onClick={toggleSourceMode}>
                <span>Source</span>
                <strong>{sourceMode === 'direct' ? 'Direct' : 'HLS'}</strong>
              </Button>
            )}
            <label className="video-menu-row">
              <span>Speed</span>
              <select value={playbackRate} onChange={(event) => setPlaybackRate(Number(event.currentTarget.value))} aria-label="Playback speed">
                {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                  <option key={rate} value={rate}>{rate}x</option>
                ))}
              </select>
            </label>
            {video.qualityVariants.length > 0 && (
              <label className="video-menu-row">
                <span>Quality</span>
                <select
                  value={video.key}
                  onChange={(event) => {
                    const choice = video.qualityVariants.find((variant) => variant.key === event.currentTarget.value);
                    if (choice) navigate(choice.appHref);
                  }}
                  aria-label="Quality variant"
                >
                  <option key={video.key} value={video.key}>{playbackOptionInfo(video).label}</option>
                  {video.qualityVariants.map((variant) => (
                    <option key={variant.key} value={variant.key}>{variant.label || 'Unknown'}</option>
                  ))}
                </select>
              </label>
            )}
            <Button type="button" variant="ghost" size="sm" className="video-menu-row" role="menuitem" onClick={openAirPlay}>
              <span>AirPlay</span>
              <strong>Open</strong>
            </Button>
            <a className="video-menu-row" role="menuitem" href={vlcHref}>
              <span>VLC</span>
              <strong>Open</strong>
            </a>
            {canDownload && (
              <a className="video-menu-row" role="menuitem" href={video.downloadHref} download>
                <span>Download</span>
                <strong>File</strong>
              </a>
            )}
            <Button type="button" variant="ghost" size="sm" className="video-menu-row" role="menuitem" onClick={shareVideo}>
              <span>Share</span>
              <strong>Link</strong>
            </Button>
          </div>
        )}
      </section>

      <VideoInfoSection video={video} />

      {chapters.length > 0 && (
        <section className="chapter-section" aria-label="Video chapters">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Scene access</p>
              <h2>Chapters</h2>
            </div>
          </div>
          <div className="chapter-list">
            {chapters.map((chapter, index) => {
              const active = activeChapter?.start === chapter.start;
              return (
                <Button
                  key={`${chapter.start}:${chapter.title}`}
                  type="button"
                  variant="ghost"
                  className={active ? 'chapter-button active' : 'chapter-button'}
                  onClick={() => seekVideo(chapter.start)}
                >
                  <span>{formatClock(chapter.start)}</span>
                  <strong>{chapter.title || `Chapter ${index + 1}`}</strong>
                </Button>
              );
            })}
          </div>
        </section>
      )}

      {video.qualityVariants.length > 0 && (
        <section className="quality-section">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Available files</p>
              <h2>Playback options</h2>
            </div>
          </div>
          <div className="playback-options">
            <a className="playback-option active" href={video.appHref} aria-current="true" aria-label={`Current ${playbackOptionInfo(video).label}`}>
              <strong>{playbackOptionInfo(video).label}</strong>
              <small>{video.durationLabel || 'Now playing'}</small>
              <em>Playing</em>
            </a>
            {video.qualityVariants.map((variant) => (
              <a
                key={variant.key}
                className="playback-option"
                href={variant.playHref}
                aria-label={`Open ${variant.label || 'version'}`}
              >
                <strong>{variant.label || 'Unknown'}</strong>
                <small>{variant.sizeLabel}</small>
                <em>Open</em>
              </a>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
