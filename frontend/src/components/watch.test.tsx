import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachUserSubtitle, deleteContinueEntry, fetchAudioTracks, fetchContinueMap, fetchRating, fetchSubtitles, fetchWatch, recordWatchHistory, saveContinueEntry, searchUserSubtitles, setRating } from '../api';
import type { AudioPlayerHandle, PlayerState } from '../hooks/audio';
import type { AudioTrackOption, SubtitleTrack, WatchTrack, WatchVideo } from '../types';
import { resetHlsLibrary } from '../media/hls';
import { resetSettingsCacheForTests } from '../utils/settings';
import { STILL_WATCHING_TIMEOUT_MS, WatchPage } from './watch';

vi.mock('../api', () => ({
  attachUserSubtitle: vi.fn(),
  fetchAudioTracks: vi.fn(),
  fetchContinueMap: vi.fn(),
  deleteContinueEntry: vi.fn(),
  fetchRating: vi.fn(),
  fetchSubtitles: vi.fn(),
  fetchWatch: vi.fn(),
  recordWatchHistory: vi.fn(),
  saveContinueEntry: vi.fn(),
  searchUserSubtitles: vi.fn(),
  setRating: vi.fn(),
}));

const fetchWatchMock = vi.mocked(fetchWatch);
const attachUserSubtitleMock = vi.mocked(attachUserSubtitle);
const fetchSubtitlesMock = vi.mocked(fetchSubtitles);
const fetchAudioTracksMock = vi.mocked(fetchAudioTracks);
const fetchContinueMapMock = vi.mocked(fetchContinueMap);
const fetchRatingMock = vi.mocked(fetchRating);
const saveContinueEntryMock = vi.mocked(saveContinueEntry);
const deleteContinueEntryMock = vi.mocked(deleteContinueEntry);
const recordWatchHistoryMock = vi.mocked(recordWatchHistory);
const searchUserSubtitlesMock = vi.mocked(searchUserSubtitles);
const setRatingMock = vi.mocked(setRating);

function makeAudio(playerOverrides?: Partial<PlayerState>): AudioPlayerHandle {
  return {
    audioRef: { current: null },
    bufferRef: { current: null },
    player: { ...emptyPlayer, ...playerOverrides },
    radioActive: false,
    playTrack: vi.fn(),
    playRadio: vi.fn(),
    armRadio: vi.fn(),
    stopRadio: vi.fn(),
    appendToQueue: vi.fn(),
    playRelative: vi.fn(),
    playQueueIndex: vi.fn(),
    addToQueue: vi.fn(),
    removeFromQueue: vi.fn(),
    clearQueue: vi.fn(),
    moveQueueItem: vi.fn(),
    moveQueueItemToNext: vi.fn(),
    shuffleQueue: vi.fn(),
    shuffleUpNext: vi.fn(),
    togglePlayback: vi.fn(),
    seek: vi.fn(),
    cycleRepeatMode: vi.fn(),
    setVolume: vi.fn(),
    toggleMute: vi.fn(),
    confirmNext: vi.fn(),
    cancelNext: vi.fn(),
    dismissPlayer: vi.fn(),
  };
}

const emptyPlayer: PlayerState = {
  track: null,
  queue: [],
  queueIndex: -1,
  playing: false,
  currentTime: 0,
  duration: 0,
  error: '',
  repeatMode: 'off',
  volume: 1,
  muted: false,
  nextTrack: null,
  nextCountdown: 5,
  queueToast: '',
};

function makeVideo(overrides: Partial<WatchVideo> = {}): WatchVideo {
  return {
    key: 'video-key',
    itemId: 'item-video-key',
    messageId: 42,
    secureHash: 'hash',
    type: 'video',
    title: 'Pilot',
    subtitle: 'S01E01',
    year: 2026,
    mediaKind: 'series',
    posterUrl: '/thumb/video-key.jpg',
    thumbUrl: '/thumb/video-key.jpg',
    backdropUrl: '/thumb/video-key-backdrop.jpg',
    duration: 120,
    durationLabel: '2:00',
    fileSize: 1000,
    fileSizeLabel: '1 KB',
    quality: '1080p',
      sourceType: '',
    genres: [],
    tags: [],
    overview: 'Episode overview',
    artist: '',
    albumTitle: '',
    href: '/watch/video-key',
    streamHref: '/stream/video-key',
    watchKey: 'video-key',
    episodeLabel: 'S01E01',
    episodeTitle: 'Pilot',
    episodeOverview: 'Episode overview',
    firstAired: '2026-01-15',
    classicHref: '/watch/video-key',
    appHref: '/app/watch/video-key',
    directSrc: '/stream/video-key',
    hlsSrc: '/hls/video-key/master.m3u8',
    subtitleBase: '/sub/video-key',
    audioTrackBase: '/hls/video-key',
    absoluteStreamHref: 'https://example.test/stream/video-key',
    downloadHref: '/download/video-key',
    vlcHref: 'vlc://stream/video-key',
    vlcTrackingToken: '',
    knownUnplayable: false,
    preferHls: false,
    videoCodec: 'h264',
    pixFmt: 'yuv420p',
    qualityVariants: [],
    nextEpisode: {
      key: 'video-key-2',
      url: '/watch/video-key-2',
      title: 'Next episode',
      season: 1,
      episode: 2,
      playHref: '/app/watch/video-key-2',
      classicHref: '/watch/video-key-2',
      posterUrl: '/thumb/video-key-2.jpg',
    },
    introStart: 0,
    introEnd: 0,
    recapStart: 0,
    recapEnd: 0,
    chapters: [],
    resumeKey: 'video-key',
    variantKey: 'video-key',
    metadata: {
      title: 'Pilot',
      year: 2026,
      overview: 'Episode overview',
      posterUrl: '/thumb/video-key.jpg',
      thumbUrl: '/thumb/video-key.jpg',
      backdropUrl: '/thumb/video-key-backdrop.jpg',
      genres: [],
      director: '',
      directors: [],
      cast: [],
      imdbId: '',
      imdbHref: '',
      trailerKey: '',
    },
    ...overrides,
  } as WatchVideo;
}

function makeTrack(overrides: Partial<WatchTrack> = {}): WatchTrack {
  return {
    key: 'track-key',
    itemId: 'item-track-key',
    type: 'track',
    messageId: 7,
    secureHash: 'hash',
    title: 'Theme',
    year: 2026,
    mediaKind: 'music',
    posterUrl: '/thumb/track.jpg',
    thumbUrl: '/thumb/track.jpg',
    backdropUrl: '/thumb/track-backdrop.jpg',
    duration: 100,
    durationLabel: '1:40',
    fileSize: 1000,
    fileSizeLabel: '1 KB',
    quality: 'mp3',
      sourceType: '',
    genres: [],
    tags: [],
    overview: '',
    artist: 'Composer',
    albumTitle: 'Album',
    href: '/watch/track-key',
    streamHref: '/stream/track-key',
    watchKey: 'track-key',
    trackNumber: 1,
    format: 'MP3',
    qualityLabel: 'MP3',
    appHref: '/app/watch/track-key',
    classicHref: '/watch/track-key',
    albumHref: '/app/album/album',
    ...overrides,
  };
}

function renderWatchPage(video = makeVideo(), options: { serverSyncEnabled?: boolean; canDownload?: boolean; navigate?: (href: string, replace?: boolean) => void } = {}) {
  fetchWatchMock.mockResolvedValue({
    mediaKind: 'video',
    item: video,
  });

  return render(
    <WatchPage
      watchKey={video.key}
      audio={makeAudio()}
      onOpenQueue={vi.fn()}
      serverSyncEnabled={options.serverSyncEnabled}
      canDownload={options.canDownload}
      navigate={options.navigate ?? vi.fn()}
    />,
  );
}

function installMediaSession() {
  const handlers = new Map<string, MediaSessionActionHandler>();
  const mediaSession = {
    metadata: null as unknown,
    playbackState: 'none',
    setActionHandler: vi.fn((action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
    }),
    setPositionState: vi.fn(),
  };
  class MockMediaMetadata {
    title: string;
    artist: string;
    album: string;
    artwork: MediaImage[];

    constructor(init: MediaMetadataInit) {
      this.title = init.title || '';
      this.artist = init.artist || '';
      this.album = init.album || '';
      this.artwork = init.artwork || [];
    }
  }
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    value: mediaSession,
  });
  Object.defineProperty(window, 'MediaMetadata', {
    configurable: true,
    value: MockMediaMetadata,
  });
  return { handlers, mediaSession };
}

beforeEach(() => {
  localStorage.clear();
  resetSettingsCacheForTests();
  fetchSubtitlesMock.mockResolvedValue([]);
  fetchAudioTracksMock.mockResolvedValue([]);
  fetchContinueMapMock.mockResolvedValue({});
  fetchRatingMock.mockResolvedValue({ rating: null, counts: { up: 0, down: 0 } });
  saveContinueEntryMock.mockResolvedValue(true);
  deleteContinueEntryMock.mockResolvedValue(undefined);
  attachUserSubtitleMock.mockResolvedValue({ ok: true, vtt: '1\n00:00:00,000 --> 00:00:01,000\nHello', label: 'English', language: 'en' });
  recordWatchHistoryMock.mockResolvedValue(undefined);
  searchUserSubtitlesMock.mockResolvedValue({ results: [] });
  setRatingMock.mockResolvedValue({ rating: null, counts: { up: 0, down: 0 } });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'mediaSession');
  Reflect.deleteProperty(window, 'MediaMetadata');
  Reflect.deleteProperty(window, 'Hls');
});

describe('WatchPage video player', () => {
  it('restores direct watch pages from server continue progress for signed-in users', async () => {
    fetchContinueMapMock.mockResolvedValue({
      'video-key': { pos: 45, dur: 120, t: 200, title: 'Pilot' },
    });
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });

    fireEvent.loadedMetadata(video);

    await waitFor(() => expect(video.currentTime).toBe(45));
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toMatchObject({
      pos: 45,
      dur: 120,
    });
  });

  it('ignores tombstoned server continue progress on direct watch pages', async () => {
    localStorage.setItem('td:cw:tombstones', JSON.stringify({ 'video-key': 300 }));
    fetchContinueMapMock.mockResolvedValue({
      'video-key': { pos: 45, dur: 120, t: 200, title: 'Pilot' },
    });
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });

    fireEvent.loadedMetadata(video);

    await waitFor(() => expect(fetchContinueMap).toHaveBeenCalled());
    expect(video.currentTime).toBe(0);
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toBeUndefined();
  });

  it('prefers newer server continue progress over stale local progress', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      'video-key': { pos: 10, dur: 120, t: 100, title: 'Pilot' },
    }));
    let resolveServer!: (value: Record<string, { pos: number; dur: number; t: number; title: string }>) => void;
    fetchContinueMapMock.mockReturnValue(new Promise((resolve) => { resolveServer = resolve; }));
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });

    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBe(10));
    video.currentTime = 12;
    fireEvent.timeUpdate(video);
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toMatchObject({ pos: 10, t: 100 });

    await act(async () => {
      resolveServer({ 'video-key': { pos: 45, dur: 120, t: 200, title: 'Pilot' } });
      await Promise.resolve();
    });

    expect(video.currentTime).toBe(45);
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toMatchObject({ pos: 45, t: 200 });
  });

  it('does not jump backward when late server progress is behind active playback', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      'video-key': { pos: 10, dur: 120, t: 100, title: 'Pilot' },
    }));
    let resolveServer!: (value: Record<string, { pos: number; dur: number; t: number; title: string }>) => void;
    fetchContinueMapMock.mockReturnValue(new Promise((resolve) => { resolveServer = resolve; }));
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });

    fireEvent.loadedMetadata(video);
    await waitFor(() => expect(video.currentTime).toBe(10));
    video.currentTime = 80;
    fireEvent.timeUpdate(video);

    await act(async () => {
      resolveServer({ 'video-key': { pos: 45, dur: 120, t: 200, title: 'Pilot' } });
      await Promise.resolve();
    });

    expect(video.currentTime).toBe(80);
    await waitFor(() => expect(saveContinueEntry).toHaveBeenCalledWith(
      'video-key',
      expect.objectContaining({ pos: 80, dur: 120, title: 'Pilot' }),
    ));
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toMatchObject({ pos: 80 });
  });

  it('does not mutate server continue state while initial server resume is pending', async () => {
    fetchContinueMapMock.mockReturnValue(new Promise(() => undefined));
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    video.currentTime = 1;

    fireEvent.loadedMetadata(video);
    view.unmount();

    expect(saveContinueEntry).not.toHaveBeenCalled();
    expect(deleteContinueEntry).not.toHaveBeenCalled();
  });

  it('saves progressed playback on unmount while initial server resume is pending', async () => {
    fetchContinueMapMock.mockReturnValue(new Promise(() => undefined));
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, get: () => 120 });
    video.currentTime = 30;

    fireEvent.timeUpdate(video);
    view.unmount();

    await waitFor(() => expect(saveContinueEntry).toHaveBeenCalledWith(
      'video-key',
      expect.objectContaining({ pos: 30, dur: 120, title: 'Pilot' }),
    ));
    expect(deleteContinueEntry).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toMatchObject({ pos: 30 });
  });

  it('records completed videos even when initial server resume is pending', async () => {
    fetchContinueMapMock.mockReturnValue(new Promise(() => undefined));
    const view = renderWatchPage(makeVideo(), { serverSyncEnabled: true });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'duration', { configurable: true, value: 120 });
    video.currentTime = 120;

    fireEvent.ended(video);

    await waitFor(() => expect(deleteContinueEntry).toHaveBeenCalledWith('video-key'));
    expect(recordWatchHistory).toHaveBeenCalledWith('video-key', 'Pilot');
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')['video-key']).toBeUndefined();
  });

  it('persists the autoplay-next preference from the player menu', async () => {
    localStorage.setItem('td:settings', JSON.stringify({ autoplayNext: false }));
    renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));

    const autoplayToggle = screen.getByRole('menuitemcheckbox', { name: /Autoplay next/i });
    expect(autoplayToggle.getAttribute('aria-checked')).toBe('false');
    expect(autoplayToggle.textContent).toContain('Off');

    fireEvent.click(autoplayToggle);

    await waitFor(() => expect(JSON.parse(localStorage.getItem('td:settings') || '{}').autoplayNext).toBe(true));
    expect(screen.getByRole('menuitemcheckbox', { name: /Autoplay next/i }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('menuitemcheckbox', { name: /Autoplay next/i }).textContent).toContain('On');
  });

  it('keeps video event handlers after switching between HLS audio tracks', async () => {
    // MSE path: hls.js owns the video element, so the m3u8 source must be
    // observed through loadSource, not the video src attribute.
    const loadedSources: string[] = [];
    class MockHls {
      static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
      static isSupported = () => true;
      on() {}
      off() {}
      loadSource(source: string) { loadedSources.push(source); }
      attachMedia() {}
      destroy() {}
    }
    Object.defineProperty(window, 'Hls', { configurable: true, value: MockHls });
    const audioTracks: AudioTrackOption[] = [
      { index: 1, language: 'eng', label: 'English', codec: 'aac' },
      { index: 2, language: 'tam', label: 'Tamil', codec: 'aac' },
    ];
    fetchAudioTracksMock.mockResolvedValue(audioTracks);
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    const audioSelect = await screen.findByLabelText('Audio track');

    fireEvent.change(audioSelect, { target: { value: '1' } });
    await waitFor(() => {
      expect(loadedSources[loadedSources.length - 1]).toBe('/hls/video-key/master.m3u8?a=1');
    });

    fireEvent.change(audioSelect, { target: { value: '2' } });
    await waitFor(() => {
      expect(loadedSources[loadedSources.length - 1]).toBe('/hls/video-key/master.m3u8?a=2');
    });

    fireEvent.ended(view.container.querySelector('video') as HTMLVideoElement);

    const panel = await screen.findByRole('dialog', { name: 'Next episode' });
    expect(within(panel).getByText('Playing next in 8s')).toBeTruthy();
    expect(within(panel).getAllByText('S01E02')).toHaveLength(2);
    expect(within(panel).getByRole('timer', { name: '8 seconds until next episode' })).toBeTruthy();
    expect(within(panel).getByRole('link', { name: 'Play now' }).getAttribute('href')).toBe('/app/watch/video-key-2');
  });

  it('lets users pause autoplay and replay from the next episode panel', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    video.currentTime = 120;
    await act(async () => {});

    fireEvent.ended(video);
    const panel = await screen.findByRole('dialog', { name: 'Next episode' });

    fireEvent.click(within(panel).getByRole('checkbox', { name: 'Autoplay' }));

    await waitFor(() => expect(JSON.parse(localStorage.getItem('td:settings') || '{}').autoplayNext).toBe(false));
    expect(within(panel).getByText('Up next')).toBeTruthy();
    expect(within(panel).getByRole('timer', { name: 'Autoplay paused' })).toBeTruthy();

    fireEvent.click(within(panel).getByRole('button', { name: 'Replay' }));

    expect(video.currentTime).toBe(0);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Next episode' })).toBeNull();
  });

  it('opens the shadcn episode picker and links to another episode', async () => {
    renderWatchPage(makeVideo({
      episodeNavigator: {
        title: 'Example Series',
        seriesHref: '/app/series/example-series',
        currentSeason: '1',
        seasons: [
          {
            key: '1', label: 'Season 1', entries: [
              { key: 'video-key', title: 'Pilot', label: 'S01E01', posterUrl: '/thumb/one.jpg', durationLabel: '42m', quality: '1080p', playHref: '/app/watch/video-key', current: true },
              { key: 'video-key-2', title: 'The next chapter', label: 'S01E02', posterUrl: '/thumb/two.jpg', durationLabel: '43m', quality: '1080p', playHref: '/app/watch/video-key-2', current: false, watched: true },
              { key: 'video-key-2b', title: 'The next chapter (720p)', label: 'S01E02', posterUrl: '/thumb/two.jpg', durationLabel: '43m', quality: '720p', playHref: '/app/watch/video-key-2b', current: false },
              { key: 'video-key-2c', title: 'Local only', label: 'S01E03', posterUrl: '/thumb/two-c.jpg', durationLabel: '44m', quality: '1080p', playHref: '/app/watch/video-key-2c', current: false },
            ],
          },
          {
            key: '2', label: 'Season 2', entries: [
              { key: 'video-key-3', title: 'A new beginning', label: 'S02E01', posterUrl: '/thumb/three.jpg', durationLabel: '45m', quality: '1080p', playHref: '/app/watch/video-key-3', current: false },
            ],
          },
        ],
      },
    }));
    // Local (anonymous) watch state also counts: S01E03 was completed offline.
    localStorage.setItem('td:watched:v1', JSON.stringify({ 'video-key-2c': Date.now() }));

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('Browse episodes'));

    const picker = await screen.findByRole('dialog', { name: 'Example Series' });
    expect(within(picker).getByText('Playing')).toBeTruthy();
    // Server-flagged watched episodes show the pill; unwatched ones do not.
    expect(within(picker).getAllByText('Watched')).toHaveLength(2);
    expect(within(picker).getByRole('link', { name: 'S01E02The next chapter43m · 1080pWatched' }).getAttribute('href')).toBe('/app/watch/video-key-2');
    fireEvent.click(within(picker).getByRole('tab', { name: 'Season 2' }));
    expect(within(picker).getByText('S02E01')).toBeTruthy();
    expect(within(picker).getByRole('link', { name: 'View all episodes' }).getAttribute('href')).toBe('/app/series/example-series');
  });

  it('hides HLS-only controls when the API omits an HLS source', async () => {
    renderWatchPage(makeVideo({ hlsSrc: '', audioTrackBase: '' }));

    await screen.findByRole('heading', { name: 'Pilot' });
    expect(fetchAudioTracksMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText('More video options'));

    expect(screen.queryByLabelText('Audio track')).toBeNull();
    expect(screen.queryByText('Source')).toBeNull();
  });

  it('starts in HLS mode when the payload prefers it (EAC3/AC3 audio)', async () => {
    class MockHls {
      static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
      static isSupported = () => true;
      static lastSource = '';
      on() {}
      off() {}
      loadSource(source: string) { MockHls.lastSource = source; }
      attachMedia() {}
      destroy() {}
    }
    Object.defineProperty(window, 'Hls', { configurable: true, value: MockHls });
    const view = renderWatchPage(makeVideo({ preferHls: true, hlsSrc: '/hls/video-key/master.m3u8' }));

    await screen.findByRole('heading', { name: 'Pilot' });
    await waitFor(() => expect(MockHls.lastSource).toBe('/hls/video-key/master.m3u8'));
  });

  it('tries the direct stream first when the payload does not prefer HLS', async () => {
    const view = renderWatchPage(makeVideo({ preferHls: false }));

    await screen.findByRole('heading', { name: 'Pilot' });
    await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('/stream/video-key'));
  });

  it('does not turn a duplicate direct-stream error into a terminal failure while switching to HLS', async () => {
    class MockHls {
      static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
      static isSupported = () => true;
      static config: Record<string, unknown> | undefined;
      constructor(config?: Record<string, unknown>) {
        MockHls.config = config;
      }
      on() {}
      off() {}
      loadSource(source: string) { MockHls.lastSource = source; }
      attachMedia() {}
      destroy() {}
      static lastSource = '';
    }
    Object.defineProperty(window, 'Hls', { configurable: true, value: MockHls });
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    video.currentTime = 42;
    fireEvent.error(video);
    fireEvent.error(video);

    await waitFor(() => expect(MockHls.lastSource).toBe('/hls/video-key/master.m3u8'));
    expect(MockHls.config?.startPosition).toBe(42);
    expect(screen.queryByText('This video needs another player')).toBeNull();
  });

  it('lets the viewer retry playback after every source has failed', async () => {
    const view = renderWatchPage(makeVideo({ hlsSrc: '' }));

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    fireEvent.error(video);

    expect(screen.getByText('This video needs another player')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.queryByText('This video needs another player')).toBeNull());
    expect(video.getAttribute('src')).toBe('/stream/video-key');
  });

  it('does not duplicate the default audio track option', async () => {
    fetchAudioTracksMock.mockResolvedValue([
      { index: 0, language: 'en', label: 'English', codec: 'aac' },
      { index: 1, language: 'ta', label: 'Tamil', codec: 'aac' },
    ]);
    renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    const audioSelect = await screen.findByLabelText('Audio track');
    const options = within(audioSelect).getAllByRole('option') as HTMLOptionElement[];

    expect(options.map((option) => option.value)).toEqual(['0', '1']);
    expect(options.map((option) => option.textContent)).toEqual(['English', 'Tamil']);
  });

  it('falls back to direct playback without showing the error overlay when HLS fails fatally', async () => {
    class MockHls {
      static Events = { ERROR: 'error', MANIFEST_PARSED: 'manifest' };
      static isSupported = () => true;
      private handlers = new Map<string, (...args: unknown[]) => void>();

      on(event: string, handler: (...args: unknown[]) => void) {
        this.handlers.set(event, handler);
      }

      off() {}

      loadSource() {
        this.handlers.get(MockHls.Events.ERROR)?.(MockHls.Events.ERROR, { fatal: true });
      }

      attachMedia() {}

      destroy() {}
    }
    Object.defineProperty(window, 'Hls', {
      configurable: true,
      value: MockHls,
    });
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Source/i }));

    await waitFor(() => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('/stream/video-key'));
    expect(screen.queryByText('This video needs another player')).toBeNull();
  });

  it('falls back to direct playback after the hls.js CDN times out and native is unsupported', async () => {
    // Covers the loader-timeout path: no Hls global, canPlayType '',
    // attachHls must not leave the video sourceless — it should attach
    // the direct stream instead.
    const nativeHls = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('');
    Reflect.deleteProperty(window, 'Hls');
    document.querySelector('script[data-hls-js]')?.remove();
    resetHlsLibrary();
    try {
      const view = renderWatchPage();

      await screen.findByRole('heading', { name: 'Pilot' });
      fireEvent.click(screen.getByLabelText('More video options'));
      fireEvent.click(screen.getByRole('menuitem', { name: /Source/i }));

      await waitFor(
        () => expect(view.container.querySelector('video')?.getAttribute('src')).toBe('/stream/video-key'),
        { timeout: 12000 },
      );
      expect(screen.queryByText('This video needs another player')).toBeNull();
    } finally {
      nativeHls.mockRestore();
      resetHlsLibrary();
    }
  });

  it('shows a fallback overlay when playback advances without decoded video frames and HLS is unavailable', async () => {
    const view = renderWatchPage(makeVideo({ hlsSrc: '', audioTrackBase: '' }));

    await screen.findByRole('heading', { name: 'Pilot' });
    vi.useFakeTimers();
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'paused', {
      configurable: true,
      get: () => false,
    });
    Object.defineProperty(video, 'videoWidth', {
      configurable: true,
      get: () => 0,
    });
    video.currentTime = 2;

    fireEvent.playing(video);
    act(() => {
      vi.advanceTimersByTime(4000);
    });

    expect(screen.getByText('This video needs another player')).toBeTruthy();
    expect(screen.getByText(/no video frames decoded/i)).toBeTruthy();
  });

  it('falls back to native WebKit fullscreen when container fullscreen is rejected', async () => {
    const requestFullscreen = vi.fn().mockRejectedValue(new Error('blocked'));
    Object.defineProperty(HTMLElement.prototype, 'requestFullscreen', {
      configurable: true,
      value: requestFullscreen,
    });
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement & {
      webkitEnterFullscreen?: () => void;
    };
    const webkitEnterFullscreen = vi.fn();
    Object.defineProperty(video, 'webkitEnterFullscreen', {
      configurable: true,
      value: webkitEnterFullscreen,
    });

    fireEvent.click(screen.getByLabelText('Fullscreen'));

    await waitFor(() => expect(requestFullscreen).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(webkitEnterFullscreen).toHaveBeenCalledTimes(1));
  });

  it('keeps skip controls in video options and mute in the video controls', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;

    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByRole('menuitem', { name: /Forward 10 seconds/ }));
    expect(video.currentTime).toBe(10);

    fireEvent.click(screen.getByRole('menuitem', { name: /Rewind 10 seconds/ }));
    expect(video.currentTime).toBe(0);

    fireEvent.click(screen.getByLabelText('Mute'));
    await waitFor(() => expect(video.muted).toBe(true));
    expect(screen.getByLabelText('Unmute')).toBeTruthy();
  });

  it('shows a timestamp preview while seeking', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const position = screen.getByLabelText('Playback position');
    fireEvent.pointerDown(position);
    fireEvent.change(position, { target: { value: '30' } });

    expect(view.container.querySelector('.video-seek-preview')?.textContent).toBe('0:30');

    fireEvent.pointerLeave(position);
    expect(view.container.querySelector('.video-seek-preview')).toBeNull();
  });

  it('shows the target timestamp before a video seek is committed', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const position = screen.getByLabelText('Playback position');
    fireEvent.pointerEnter(position, { clientX: 20 });

    expect(view.container.querySelector('.video-seek-preview')).toBeTruthy();

    fireEvent.pointerLeave(position);
    expect(view.container.querySelector('.video-seek-preview')).toBeNull();
  });

  it('retries an embedded subtitle while extraction finishes instead of requiring a refresh', async () => {
    const subtitles: SubtitleTrack[] = [
      { id: 'eng', url: '/sub/video-key/en.vtt', language: 'en', label: 'English', codec: 'vtt', kind: 'embedded' },
    ];
    fetchSubtitlesMock.mockResolvedValue(subtitles);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '0.001' } }))
      .mockResolvedValueOnce(new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:english');
    const view = renderWatchPage();

    try {
      await screen.findByRole('heading', { name: 'Pilot' });
      const captionsButton = await screen.findByLabelText('Turn captions on') as HTMLButtonElement;
      await waitFor(() => expect(captionsButton.disabled).toBe(false));
      fireEvent.click(captionsButton);

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(view.container.querySelector('track')?.getAttribute('src')).toBe('blob:english'));
    } finally {
      createObjectUrl.mockRestore();
    }
  });

  it('kicks a showing track whose cues stopped rendering while playing', async () => {
    const subtitles: SubtitleTrack[] = [
      { id: 'eng', url: '/sub/video-key/en.vtt', language: 'en', label: 'English', codec: 'vtt', kind: 'subtitles' },
    ];
    fetchSubtitlesMock.mockResolvedValue(subtitles);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello', { status: 200 })));
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:english');
    const view = renderWatchPage();

    try {
      await screen.findByRole('heading', { name: 'Pilot' });
      const captionsButton = await screen.findByLabelText('Turn captions on') as HTMLButtonElement;
      await waitFor(() => expect(captionsButton.disabled).toBe(false));
      fireEvent.click(captionsButton);
      await waitFor(() => expect(view.container.querySelector('track')).toBeTruthy());

      const video = view.container.querySelector('video') as HTMLVideoElement;
      const modeLog: TextTrackMode[] = [];
      // jsdom has no TextTrack implementation; this stub records mode writes
      // so the synchronous hidden→showing flip is observable.
      const trackStub = {
        get mode() { return modeLog[modeLog.length - 1] ?? 'showing'; },
        set mode(value: TextTrackMode) { modeLog.push(value); },
        cues: [{}],
        activeCues: [] as unknown[],
        id: '',
      };
      const textTrack = trackStub as unknown as TextTrack;
      Object.defineProperty(video, 'textTracks', { configurable: true, value: [textTrack] });
      Object.defineProperty(video, 'readyState', { configurable: true, value: 2 });
      Object.defineProperty(video, 'paused', { configurable: true, value: false });

      // The kick flips showing → hidden → showing in one tick; assert the
      // sequence rather than polling the (already restored) final mode.
      fireEvent.timeUpdate(video);
      expect(modeLog).toEqual(['hidden', 'showing']);

      // A healthy track (active cues present) is left alone.
      modeLog.length = 0;
      trackStub.activeCues = [{}];
      fireEvent.timeUpdate(video);
      expect(modeLog).toEqual([]);

      // Paused playback never kicks, even with empty active cues.
      trackStub.activeCues = [];
      Object.defineProperty(video, 'paused', { configurable: true, value: true });
      fireEvent.timeUpdate(video);
      expect(modeLog).toEqual([]);
    } finally {
      createObjectUrl.mockRestore();
    }
  });

  it('shows a decoded video frame in the seek preview when the browser exposes one', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 320 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 180 });
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const toDataUrl = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,preview');

    try {
      const position = screen.getByLabelText('Playback position');
      fireEvent.pointerDown(position);
      fireEvent.change(position, { target: { value: '30' } });
      fireEvent.seeked(video);

      await waitFor(() => expect(view.container.querySelector('.video-seek-preview img')?.getAttribute('src')).toBe('data:image/jpeg;base64,preview'));
    } finally {
      getContext.mockRestore();
      toDataUrl.mockRestore();
    }
  });

  it('shows skip recap during the recap window and jumps to recap end', async () => {
    const view = renderWatchPage(makeVideo({ recapStart: 30, recapEnd: 45 }));

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    video.currentTime = 32;
    fireEvent.timeUpdate(video);

    fireEvent.click(await screen.findByRole('button', { name: /Skip recap/i }));

    expect(video.currentTime).toBe(45);
  });

  it('renders chapter markers and seeks from chapter buttons', async () => {
    const view = renderWatchPage(makeVideo({
      chapters: [
        { start: 0, title: 'Opening' },
        { start: 75, title: 'First turn' },
      ],
    }));

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;

    expect(view.container.querySelectorAll('.video-chapter-markers span')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /First turn/i }));

    expect(video.currentTime).toBe(75);
  });

  it('toggles playback when clicking the video surface', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const shell = view.container.querySelector('.video-shell') as HTMLElement;
    vi.useFakeTimers();

    fireEvent.click(shell);
    expect(play).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(280);
    });

    expect(play).toHaveBeenCalledTimes(1);
  });

  it('seeks on video surface double-click without triggering the single-click toggle', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const shell = view.container.querySelector('.video-shell') as HTMLElement;
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(shell, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 0, top: 0, width: 200, height: 112, right: 200, bottom: 112, x: 0, y: 0, toJSON: () => ({}) }),
    });
    video.currentTime = 5;
    vi.useFakeTimers();

    fireEvent.click(shell, { detail: 1, clientX: 150 });
    fireEvent.dblClick(shell, { clientX: 150 });

    expect(video.currentTime).toBe(15);

    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(play).not.toHaveBeenCalled();
  });

  it('wires Media Session controls to the video player', async () => {
    const { handlers, mediaSession } = installMediaSession();
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    await waitFor(() => expect(handlers.get('play')).toBeTruthy());
    expect(mediaSession.metadata).toMatchObject({ title: 'Pilot', artist: 'series', album: 'S01E01' });
    expect(mediaSession.playbackState).toBe('paused');

    handlers.get('play')?.({ action: 'play' });
    expect(play).toHaveBeenCalledTimes(1);
    expect(mediaSession.playbackState).toBe('playing');

    handlers.get('seekto')?.({ action: 'seekto', seekTime: 42 });
    expect(video.currentTime).toBe(42);
    expect(mediaSession.setPositionState).toHaveBeenLastCalledWith(expect.objectContaining({ position: 42 }));

    handlers.get('seekbackward')?.({ action: 'seekbackward', seekOffset: 12 });
    expect(video.currentTime).toBe(30);
    handlers.get('seekforward')?.({ action: 'seekforward', seekOffset: 5 });
    expect(video.currentTime).toBe(35);

    handlers.get('pause')?.({ action: 'pause' });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(mediaSession.playbackState).toBe('paused');
  });

  it('handles keyboard media keys in the video player', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    video.currentTime = 20;

    fireEvent.keyDown(window, { key: 'MediaPlay' });
    expect(play).toHaveBeenCalledTimes(1);

    const optionsButton = screen.getByLabelText('More video options');
    optionsButton.focus();
    fireEvent.keyDown(optionsButton, { key: 'MediaPause' });
    expect(pause).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'MediaTrackPrevious' });
    expect(video.currentTime).toBe(0);
  });

  it('hides video controls during playback and reveals them on pointer movement', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    vi.useFakeTimers();
    const shell = view.container.querySelector('.video-shell') as HTMLElement;
    const video = view.container.querySelector('video') as HTMLVideoElement;

    fireEvent.play(video);
    expect(shell.className).toContain('controls-visible');
    await act(async () => {});
    act(() => {
      vi.advanceTimersByTime(2300);
    });
    expect(shell.className).toContain('controls-hidden');

    fireEvent.pointerMove(shell);

    expect(shell.className).toContain('controls-visible');
  });

  it('pauses unattended playback and prompts to keep watching', async () => {
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    vi.useFakeTimers();
    const video = view.container.querySelector('video') as HTMLVideoElement;

    fireEvent.play(video);
    await act(async () => {});
    act(() => {
      vi.advanceTimersByTime(STILL_WATCHING_TIMEOUT_MS);
    });

    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: /Still watching/i })).toBeTruthy();
    expect(screen.getByText('We paused the stream to save bandwidth.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Keep watching/i }));

    expect(play).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: /Still watching/i })).toBeNull();
  });

  it('toggles captions from the visible fullscreen-safe controls', async () => {
    const subtitles: SubtitleTrack[] = [
      { id: 'eng', url: '/sub/video-key/en.vtt', language: 'en', label: 'English', codec: 'vtt', kind: 'subtitles' },
    ];
    fetchSubtitlesMock.mockResolvedValue(subtitles);
    const fetchMock = vi.fn().mockResolvedValue(new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:english');
    const view = renderWatchPage();

    try {
      await screen.findByRole('heading', { name: 'Pilot' });
      const captionsButton = await screen.findByLabelText('Turn captions on') as HTMLButtonElement;
      await waitFor(() => expect(captionsButton.disabled).toBe(false));

      fireEvent.click(captionsButton);

      expect(screen.getByLabelText('Turn captions off')).toBeTruthy();
      await waitFor(() => expect(view.container.querySelector('track')?.getAttribute('src')).toBe('blob:english'));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      createObjectUrl.mockRestore();
    }
  });

  it('keeps volume and quality variants available inside the video menu', async () => {
    const navigate = vi.fn();
    const view = renderWatchPage(makeVideo({
      qualityVariants: [{ key: 'video-key-720', label: '720p', sizeLabel: '1.4 GiB', playHref: '/app/watch/video-key-720', appHref: '/app/watch/video-key-720' }],
    }), { navigate });

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    fireEvent.click(screen.getByLabelText('More video options'));

    fireEvent.change(screen.getByLabelText('Video volume'), { target: { value: '0.4' } });
    await waitFor(() => expect(video.volume).toBe(0.4));

    const qualitySelect = screen.getByLabelText('Quality variant') as HTMLSelectElement;
    expect(qualitySelect.options[qualitySelect.selectedIndex]?.textContent).toBe('1080p');
    expect(qualitySelect.options).toHaveLength(2);
    expect(qualitySelect.options[1]?.textContent).toBe('720p');

    fireEvent.change(qualitySelect, { target: { value: 'video-key-720' } });
    expect(navigate).toHaveBeenCalledWith('/app/watch/video-key-720');
  });

  it('opens subtitle search in its own sheet instead of extending the playback menu', async () => {
    renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByText('Find subtitles'));

    const status = await screen.findByRole('status');
    const findButton = screen.getByText('Find subtitles').closest('button');
    const sheet = screen.getByRole('dialog', { name: 'Pilot' });
    if (!findButton) throw new Error('Subtitle search action is missing');
    expect(status.textContent).toBe('No matching subtitles found.');
    expect(sheet.contains(status)).toBe(true);
    expect(sheet.contains(findButton)).toBe(true);
    expect(screen.queryByText('AirPlay')).toBeNull();
  });

  it('adds an online subtitle as the active default caption track', async () => {
    searchUserSubtitlesMock.mockResolvedValue({
      results: [{ id: 'online-en', format: 'srt', language: 'en', label: 'English', release: 'Endgame.1080p', fileName: 'endgame.en.srt', hearingImpaired: false, source: 'opensubtitles' }],
    });
    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:online-english');
    const view = renderWatchPage();

    try {
      await screen.findByRole('heading', { name: 'Pilot' });
      fireEvent.click(screen.getByLabelText('More video options'));
      fireEvent.click(screen.getByText('Find subtitles'));
      await screen.findByText('Endgame.1080p · opensubtitles');
      fireEvent.click(screen.getByRole('button', { name: /English.*Add/i }));

      await waitFor(() => expect(attachUserSubtitleMock).toHaveBeenCalledWith('video-key', 'online-en'));
      await waitFor(() => expect(view.container.querySelector('track')?.getAttribute('src')).toBe('blob:online-english'));
      expect(view.container.querySelector('track')?.hasAttribute('default')).toBe(true);
      expect(screen.queryByText(/Preparing captions/i)).toBeNull();
    } finally {
      createObjectUrl.mockRestore();
    }
  });

  it('offers a language filter dropdown only when multiple languages are found', async () => {
    searchUserSubtitlesMock.mockResolvedValue({
      results: [
        { id: 'en-1', format: 'srt', language: 'en', label: 'English', release: 'A.1080p', fileName: 'a.en.srt', hearingImpaired: false, source: 'opensubtitles' },
        { id: 'en-2', format: 'srt', language: 'en', label: 'English', release: 'B.720p', fileName: 'b.en.srt', hearingImpaired: false, source: 'opensubtitles' },
        { id: 'ta-1', format: 'srt', language: 'ta', label: 'Tamil', release: 'C.1080p', fileName: 'c.ta.srt', hearingImpaired: false, source: 'opensubtitles' },
      ],
    });
    renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByText('Find subtitles'));
    await screen.findByText('A.1080p · opensubtitles');

    const filter = screen.getByLabelText('Filter subtitles by language') as HTMLSelectElement;
    expect(filter).toBeTruthy();
    expect(filter.options).toHaveLength(3); // All languages + en + ta

    // Selecting a language narrows the results to that group.
    fireEvent.change(filter, { target: { value: 'ta' } });
    expect(screen.getByText('C.1080p · opensubtitles')).toBeTruthy();
    expect(screen.queryByText('A.1080p · opensubtitles')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Pilot' }).querySelectorAll('.subtitle-search-lang')).toHaveLength(1);

    // Back to all languages restores every group.
    fireEvent.change(filter, { target: { value: '' } });
    expect(screen.getByText('A.1080p · opensubtitles')).toBeTruthy();
    expect(screen.getByText('C.1080p · opensubtitles')).toBeTruthy();
  });

  it('hides the language filter when results speak one language', async () => {
    searchUserSubtitlesMock.mockResolvedValue({
      results: [
        { id: 'en-1', format: 'srt', language: 'en', label: 'English', release: 'A.1080p', fileName: 'a.en.srt', hearingImpaired: false, source: 'opensubtitles' },
        { id: 'en-2', format: 'srt', language: 'en', label: 'English', release: 'B.720p', fileName: 'b.en.srt', hearingImpaired: false, source: 'opensubtitles' },
      ],
    });
    renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByText('Find subtitles'));
    await screen.findByText('A.1080p · opensubtitles');

    expect(screen.queryByLabelText('Filter subtitles by language')).toBeNull();
  });

  it('exposes VLC as a direct player action without opening the options menu', async () => {
    renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });

    const vlcLink = screen.getByRole('link', { name: 'Open in VLC' });
    expect(vlcLink.getAttribute('href')).toBe('vlc://https://example.test/stream/video-key');
    expect(screen.queryByRole('menu', { name: 'Video options' })).toBeNull();
  });

  it('hides the video download menu action when downloads are disabled', async () => {
    renderWatchPage(makeVideo(), { canDownload: false });

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));

    expect(screen.queryByRole('menuitem', { name: /Download\s*File/i })).toBeNull();
    expect(screen.getByRole('menuitem', { name: /Share\s*Link/i })).toBeTruthy();
  });

  it('does not repeat the quality as a subtitle in the video titlebar', async () => {
    const view = renderWatchPage(makeVideo({ quality: '720p', subtitle: '720p' }));

    await screen.findByRole('heading', { name: 'Pilot' });

    const titlebar = view.container.querySelector('.video-titlebar') as HTMLElement;
    expect(titlebar.firstElementChild?.querySelector('h1')?.textContent).toBe('Pilot');
    expect(titlebar.querySelector('a')).toBeNull();
    expect(view.container.querySelector('.video-titlebar p:not(.eyebrow)')).toBeNull();
    expect(view.container.querySelector('.video-topbar-copy span')).toBeNull();
  });

  it('shows movie and series context below the video player', async () => {
    renderWatchPage(makeVideo({
      genres: ['Drama'],
      metadata: {
        ...makeVideo().metadata,
        title: 'The Pilot',
        year: 2026,
        overview: 'A broader show overview',
        genres: ['Sci-Fi'],
        directors: [{ name: 'Jane Director', href: '/app/person/jane-director' }],
        cast: [
          { name: 'Lead Actor', href: '/app/person/lead-actor' },
          { name: 'Supporting Actor', href: '/app/person/supporting-actor' },
        ],
        imdbId: 'tt1234567',
        imdbHref: 'https://www.imdb.com/title/tt1234567/',
      },
    }));

    await screen.findByRole('heading', { name: 'Pilot' });

    const info = within(screen.getByLabelText('Movie and series information'));
    expect(info.getByRole('heading', { name: 'Episode details' })).toBeTruthy();
    expect(info.getByText('Episode overview')).toBeTruthy();
    expect(info.getByText('S01E01')).toBeTruthy();
    // Locale-independent: the environment's ICU default may be 'und'
    // (rendering "2026 M01 15"), 'en-US' ("Jan 15, 2026"), etc. Assert the
    // parts, not the rendering — the date must contain year 2026 AND day 15.
    const airedText = info.getByLabelText('Media details').textContent || '';
    expect(airedText).toContain('2026');
    expect(airedText).toContain('15');
    expect(info.getByText(/From/).textContent).toContain('From The Pilot');
    expect(info.getByText('Drama')).toBeTruthy();
    expect(info.getByRole('link', { name: 'Jane Director' }).getAttribute('href')).toBe('/app/person/jane-director');
    expect(info.getByRole('link', { name: 'Lead Actor' }).getAttribute('href')).toBe('/app/person/lead-actor');
    expect(info.getByRole('link', { name: 'IMDb' }).getAttribute('href')).toBe('https://www.imdb.com/title/tt1234567/');
  });

  it('uses a neutral overview heading instead of repeating the generic about label', async () => {
    renderWatchPage(makeVideo({
      title: 'Chaotic Family',
      subtitle: '480p',
      episodeLabel: '',
      mediaKind: 'movie',
      metadata: {
        ...makeVideo().metadata,
        title: 'Chaotic Family',
        overview: 'A dark comedy centered around a chaotic family.',
      },
    }));

    await screen.findByRole('heading', { name: 'Chaotic Family' });

    const info = within(screen.getByLabelText('Movie and series information'));
    expect(info.getByText('About this title')).toBeTruthy();
    expect(info.getByRole('heading', { name: 'Overview' })).toBeTruthy();
    expect(info.queryByRole('heading', { name: 'About this title' })).toBeNull();
  });

  it('shows uploaded subtitle status only inside the options menu', async () => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:subtitle'),
    });
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello'], 'custom.vtt', { type: 'text/vtt' });

    fireEvent.change(input, { target: { files: [file] } });

    const status = await screen.findByRole('status');
    expect(status.textContent).toBe('Loaded "custom.vtt" as subtitles.');
    expect(status.className).toBe('video-menu-status');
    expect(view.container.querySelector('.subtitle-status')).toBeNull();
  });

  it('supports keyboard shortcuts for video seeking and mute', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    await act(async () => {});

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(video.currentTime).toBe(5);

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(video.currentTime).toBe(0);

    fireEvent.keyDown(window, { key: 'l' });
    expect(video.currentTime).toBe(10);

    fireEvent.keyDown(window, { key: 'j' });
    expect(video.currentTime).toBe(0);

    fireEvent.keyDown(window, { key: 'm' });
    await waitFor(() => expect(video.muted).toBe(true));
  });

  it('auto-skips the intro when the setting is on, with a toast', async () => {
    const view = renderWatchPage(makeVideo({ introStart: 5, introEnd: 35 }));
    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    await act(async () => {});

    fireEvent.play(video);
    await act(async () => {});
    video.currentTime = 6;
    fireEvent.timeUpdate(video);
    await act(async () => {});

    expect(video.currentTime).toBe(35);
    expect(screen.getByText('Skipped the intro')).toBeTruthy();
  });

  it('leaves the playhead alone when auto-skip is off, but keeps the button', async () => {
    localStorage.setItem('td:settings', JSON.stringify({ autoSkipIntro: false }));
    resetSettingsCacheForTests();
    const view = renderWatchPage(makeVideo({ introStart: 5, introEnd: 35 }));
    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    await act(async () => {});

    fireEvent.play(video);
    await act(async () => {});
    video.currentTime = 6;
    fireEvent.timeUpdate(video);
    await act(async () => {});

    expect(video.currentTime).toBe(6);
    expect(screen.getByRole('button', { name: /Skip intro/i })).toBeTruthy();
  });

  it('auto-skips the recap exactly once per episode', async () => {
    const view = renderWatchPage(makeVideo({ recapStart: 10, recapEnd: 40 }));
    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    await act(async () => {});

    fireEvent.play(video);
    video.currentTime = 11;
    fireEvent.timeUpdate(video);
    await act(async () => {});
    expect(video.currentTime).toBe(40);

    // Back inside the recap (user scrubbed): must not yank a second time.
    video.currentTime = 12;
    fireEvent.timeUpdate(video);
    await act(async () => {});
    expect(video.currentTime).toBe(12);
  });

  it('applies playback speed changes from the video controls', async () => {
    const view = renderWatchPage();

    await screen.findByRole('heading', { name: 'Pilot' });
    const video = view.container.querySelector('video') as HTMLVideoElement;

    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.change(screen.getByLabelText('Playback speed'), { target: { value: '1.5' } });

    await waitFor(() => expect(video.playbackRate).toBe(1.5));
  });
});

describe('WatchPage audio player', () => {
  it('shows a timestamp preview while seeking an audio track', async () => {
    const track = makeTrack();
    fetchWatchMock.mockResolvedValue({
      mediaKind: 'music',
      item: track,
      albumTracks: [track],
    });
    const view = render(
      <WatchPage
        watchKey={track.key}
        audio={makeAudio({ track, queue: [track], queueIndex: 0, currentTime: 12, duration: 100 })}
        onOpenQueue={vi.fn()}
        navigate={vi.fn()}
      />,
    );

    await screen.findByRole('heading', { name: 'Theme', level: 1 });
    const position = screen.getByLabelText('Playback position');
    fireEvent.pointerDown(position);
    fireEvent.change(position, { target: { value: '30' } });

    expect(view.container.querySelector('.audio-seek-preview')?.textContent).toBe('0:30');

    fireEvent.pointerLeave(position);
    expect(view.container.querySelector('.audio-seek-preview')).toBeNull();
  });

  it('commits a single click on the audio scrubber even when React batches the pointer events', async () => {
    // A real click dispatches pointerdown/input/pointerup in one task; React
    // 19 flushes them as a single render, so an onPointerUp reading the
    // preview *state* would see the pre-click value and skip the seek
    // (the two-clicks-to-seek bug). The commit must come from the ref.
    const track = makeTrack();
    fetchWatchMock.mockResolvedValue({ mediaKind: 'music', item: track, albumTracks: [track] });
    const seek = vi.fn();
    const audio = makeAudio({ track, queue: [track], queueIndex: 0, currentTime: 5, duration: 100 });
    audio.seek = seek;
    render(
      <WatchPage
        watchKey={track.key}
        audio={audio}
        onOpenQueue={vi.fn()}
        navigate={vi.fn()}
      />,
    );

    await screen.findByRole('heading', { name: 'Theme', level: 1 });
    const position = screen.getByLabelText('Playback position');
    // act() around all three events keeps them in one batch, like a real click.
    act(() => {
      fireEvent.pointerDown(position);
      fireEvent.change(position, { target: { value: '40' } });
      fireEvent.pointerUp(position);
    });
    expect(seek).toHaveBeenCalledWith(40);
  });

  it('commits a single click on the video scrubber even when React batches the pointer events', async () => {
    const view = renderWatchPage();
    await screen.findByRole('heading', { name: 'Pilot' });
    const video = document.querySelector('video')!;
    // Duration drives rangeMax; jsdom needs it stubbed.
    Object.defineProperty(video, 'duration', { configurable: true, value: 100 });
    const position = screen.getByLabelText('Playback position');
    act(() => {
      fireEvent.pointerDown(position);
      fireEvent.change(position, { target: { value: '60' } });
      fireEvent.pointerUp(position);
    });
    expect(video.currentTime).toBe(60);
  });

  it('shows the target timestamp when hovering an audio seek bar', async () => {
    const track = makeTrack();
    fetchWatchMock.mockResolvedValue({ mediaKind: 'music', item: track, albumTracks: [track] });
    const view = render(
      <WatchPage watchKey={track.key} audio={makeAudio({ track, queue: [track], queueIndex: 0, duration: 100 })} onOpenQueue={vi.fn()} navigate={vi.fn()} />,
    );

    await screen.findByRole('heading', { name: 'Theme', level: 1 });
    const position = screen.getByLabelText('Playback position');
    fireEvent.pointerEnter(position, { clientX: 20 });

    expect(view.container.querySelector('.audio-seek-preview')).toBeTruthy();

    fireEvent.pointerLeave(position);
    expect(view.container.querySelector('.audio-seek-preview')).toBeNull();
  });

  it('keeps queue available from the audio watch page even for one track', async () => {
    const track = makeTrack();
    const onOpenQueue = vi.fn();
    fetchWatchMock.mockResolvedValue({
      mediaKind: 'music',
      item: track,
      albumTracks: [track],
    });

    render(
      <WatchPage
        watchKey={track.key}
        audio={makeAudio({ track, queue: [track], queueIndex: 0 })}
        onOpenQueue={onOpenQueue}
        navigate={vi.fn()}
      />,
    );

    await screen.findByRole('heading', { name: 'Theme', level: 1 });
    const queueButton = screen.getByLabelText('Open queue') as HTMLButtonElement;
    expect(queueButton.disabled).toBe(false);

    fireEvent.click(queueButton);
    expect(onOpenQueue).toHaveBeenCalledTimes(1);
  });

  it('shows audio playback failures next to the controls with recovery actions', async () => {
    const track = makeTrack();
    const audio = makeAudio({
      track,
      queue: [track],
      queueIndex: 0,
      error: 'This browser cannot play the FLAC stream.',
    });
    fetchWatchMock.mockResolvedValue({
      mediaKind: 'music',
      item: track,
      albumTracks: [track],
    });

    render(
      <WatchPage
        watchKey={track.key}
        audio={audio}
        onOpenQueue={vi.fn()}
        navigate={vi.fn()}
      />,
    );

    await screen.findByRole('heading', { name: 'Theme', level: 1 });
    expect(screen.getByRole('status').textContent).toContain('FLAC stream');

    fireEvent.click(screen.getByText('Retry'));
    expect(audio.togglePlayback).toHaveBeenCalledWith(track, [track]);
    expect(screen.queryByRole('link', { name: /Classic/i })).toBeNull();
  });

  it('hides the audio download action when downloads are disabled', async () => {
    const track = makeTrack();
    fetchWatchMock.mockResolvedValue({
      mediaKind: 'music',
      item: track,
      albumTracks: [track],
    });

    render(
      <WatchPage
        watchKey={track.key}
        audio={makeAudio({ track, queue: [track], queueIndex: 0 })}
        onOpenQueue={vi.fn()}
        navigate={vi.fn()}
        canDownload={false}
      />,
    );

    await screen.findByRole('heading', { name: 'Theme', level: 1 });
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Share' })).toBeTruthy();
  });
});

describe('shortcuts overlay', () => {
  it('opens from the info button and closes on Escape even with focus on its close button', async () => {
    const view = renderWatchPage(makeVideo());
    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByLabelText('More video options')); // close the menu
    await act(async () => {});

    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy();
    expect(screen.getByText('Play or pause')).toBeTruthy();
    expect(screen.getByText('Back / forward 10 seconds')).toBeTruthy();

    // Focus lands on the panel's close button; Escape must still dismiss.
    (view.container.querySelector('.shortcuts-panel .icon-button') as HTMLElement).focus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
  });

  it('does not hijack playback keys while the overlay is closed', async () => {
    const view = renderWatchPage(makeVideo());
    await screen.findByRole('heading', { name: 'Pilot' });
    fireEvent.click(screen.getByLabelText('More video options'));
    fireEvent.click(screen.getByLabelText('More video options')); // close the menu
    await act(async () => {});

    // 'c' toggles captions, not the overlay
    fireEvent.keyDown(window, { key: 'c' });
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Video options' })).toBeNull();
  });
});
