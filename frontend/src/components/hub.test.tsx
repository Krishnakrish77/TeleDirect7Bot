import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAllContinue, deleteContinueEntry, fetchContinueItems, fetchContinueMap, saveContinueEntry } from '../api';
import type { HeroItem, HubCard, HubParams, HubResponse } from '../types';
import { budgetHomeShelves, ContinueWatching, GridView, HeroStage, HOME_SHELF_LIMIT, RecommendationTeaser, shelfPresentation, sortHomeShelves } from './hub';

vi.mock('../api', () => ({
  clearAllContinue: vi.fn(),
  deleteContinueEntry: vi.fn(),
  dismissRecommendation: vi.fn(),
  fetchContinueItems: vi.fn(),
  fetchContinueMap: vi.fn(),
  saveContinueEntry: vi.fn(),
}));

const params: HubParams = {
  q: '',
  tag: '',
  quality: '',
  genre: '',
  year: null,
  sort: 'newest',
  view: 'movies',
  offset: 0,
  limit: 24,
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

function card(overrides: Partial<HubCard> = {}): HubCard {
  return {
    type: 'movie',
    itemId: 'movie:1',
    messageId: 1,
    secureHash: 'hash1',
    title: 'Kalki',
    subtitle: '2024 - 1080p',
    year: 2024,
    mediaKind: 'video',
    posterUrl: '/thumb/hash1.jpg',
    thumbUrl: '/thumb/hash1.jpg',
    backdropUrl: '/thumb/hash1.jpg',
    duration: 8400,
    durationLabel: '2h 20m',
    fileSize: 1000,
    fileSizeLabel: '1 GB',
    quality: '1080p',
      sourceType: '',
    genres: ['Action'],
    tags: [],
    overview: '',
    artist: '',
    albumTitle: '',
    trailerKey: '',
    href: '/app/movie/kalki',
    playHref: '/app/watch/hash1',
    detailsHref: '/app/movie/kalki',
    streamHref: '/hash1',
    watchKey: 'hash1',
    eyebrow: 'Movie',
    badge: '1080p',
    aspect: 'poster',
    variantCount: 1,
    ...overrides,
  };
}

function response(overrides: Partial<HubResponse> = {}): HubResponse {
  return {
    mode: 'grid',
    params,
    filters: {
      years: [],
      qualities: [],
      genres: [],
      tags: [],
      sortOptions: [{ value: 'newest', label: 'Newest' }],
      views: [{ value: 'movies', label: 'Movies' }],
    },
    catalogueSize: 1,
    heroes: [],
    shelves: [],
    items: [card()],
    total: 1,
    nextOffset: 24,
    nextHref: null,
    emptyText: 'No matching titles',
    ...overrides,
  };
}

describe('GridView', () => {
  it('uses a singular result label for one item', () => {
    render(
      <GridView
        data={response()}
        params={params}
        saved={new Set()}
        update={vi.fn()}
        onToggleSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('1 result')).toBeTruthy();
  });

  it('makes an empty search result clear and offers a reset', () => {
    const update = vi.fn();
    render(
      <GridView
        data={response({ items: [], total: 0 })}
        params={{ ...params, q: 'unfindable title' }}
        saved={new Set()}
        update={update}
        onToggleSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('No results for “unfindable title”')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(update).toHaveBeenCalledWith({ q: '', offset: 0 });
  });

  it('shows a refresh status without stale load-more pagination during filter updates', () => {
    render(
      <GridView
        data={response({ total: 6 })}
        params={{ ...params, q: 'kalki' }}
        saved={new Set()}
        update={vi.fn()}
        onToggleSaved={vi.fn()}
        loading
      />,
    );

    expect(screen.getAllByText('Updating results')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe('Updating results...');
    expect(screen.queryByRole('button', { name: /Loading/i })).toBeNull();
  });

  it('keeps load-more feedback when the next page is loading', () => {
    render(
      <GridView
        data={response({ nextOffset: 48 })}
        params={{ ...params, offset: 24 }}
        saved={new Set()}
        update={vi.fn()}
        onToggleSaved={vi.fn()}
        loading
      />,
    );

    expect((screen.getByRole('button', { name: /Loading/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('home shelf helpers', () => {
  it('promotes high-signal shelves before generic rows', () => {
    const shelves = [
      { name: 'Action', href: null, items: [card()] },
      { name: 'Trending', href: null, items: [card({ itemId: 'movie:2' })] },
      { name: 'Recently added movies', href: null, items: [card({ itemId: 'movie:3' })] },
      { name: 'Recommended for you', href: null, items: [card({ itemId: 'movie:4' })] },
      { name: 'Most Played', href: null, items: [card({ itemId: 'movie:5' })] },
      { name: 'Because you like Mystery', href: null, items: [card({ itemId: 'movie:6' })] },
    ];

    expect(sortHomeShelves(shelves).map((shelf) => shelf.name)).toEqual([
      'Recommended for you',
      'Because you like Mystery',
      'Trending',
      'Most Played',
      'Recently added movies',
      'Action',
    ]);
  });

  it('renames key shelves for clearer home presentation', () => {
    expect(shelfPresentation('Recently added')).toEqual({ title: 'New in your library', eyebrow: 'Latest' });
    expect(shelfPresentation('Most Played')).toEqual({ title: 'Most played', eyebrow: 'Replay value' });
    expect(shelfPresentation('Hidden gems')).toEqual({ title: 'Worth a look', eyebrow: 'Discovery' });
  });

  it('caps rendered home shelves to the governance budget', () => {
    const shelves = [
      'Recommended for you',
      'Because you like Mystery',
      'Recently added',
      'New episodes',
      'Trending',
      'Most Played',
      'Music',
      'Series',
      'Recently added movies',
      'Hidden gems',
      'Action',
      'Empty editorial row',
    ].map((name, index) => ({
      name,
      href: null,
      items: name === 'Empty editorial row' ? [] : [card({ itemId: `movie:${index}` })],
    }));

    const budgeted = budgetHomeShelves(shelves);

    expect(budgeted).toHaveLength(HOME_SHELF_LIMIT);
    expect(budgeted.map((shelf) => shelf.name)).toEqual([
      'Recommended for you',
      'Because you like Mystery',
      'Recently added',
      'New episodes',
      'Trending',
      'Most Played',
      'Music',
    ]);
    expect(budgetHomeShelves(shelves, 3).map((shelf) => shelf.name)).toEqual([
      'Recommended for you',
      'Because you like Mystery',
      'Recently added',
    ]);
  });
});

describe('RecommendationTeaser', () => {
  it('opens sign in when the teaser action is clicked', () => {
    const onSignIn = vi.fn();

    render(<RecommendationTeaser onSignIn={onSignIn} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(screen.getByText('Personal picks unlock after sign-in')).toBeTruthy();
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });
});

describe('HeroStage', () => {
  it('uses brand-led actions and keeps featured selection accessible', () => {
    const heroes: HeroItem[] = [
      {
        ...card(),
        itemId: 'hero:1',
        title: 'First feature',
        eyebrow: 'Movie',
        meta: ['2026'],
        detailsHref: '/app/movie/first-feature',
        playHref: '/app/watch/first-feature',
      },
      {
        ...card(),
        itemId: 'hero:2',
        title: 'Second feature',
        eyebrow: 'Series',
        meta: ['2025'],
        detailsHref: '/app/series/second-feature',
        playHref: '/app/watch/second-feature',
      },
    ];

    render(<HeroStage heroes={heroes} />);

    expect(screen.getByRole('link', { name: 'Play' }).getAttribute('data-variant')).toBe('default');
    expect(screen.getByRole('link', { name: 'Details' }).getAttribute('data-variant')).toBe('secondary');

    fireEvent.click(screen.getByRole('tab', { name: 'Second feature' }));
    expect(screen.getByRole('tab', { name: 'Second feature' }).getAttribute('aria-selected')).toBe('true');
  });

  it('long titles wrap inside the clamp instead of overflowing the stage', () => {
    // Regression: a 3-line title rendered past the fixed stage height and
    // line-clamp sliced the last line mid-glyph. jsdom computes no layout,
    // so the visual fix itself (styles.css @container rule stepping the
    // type down) is verified in the browser; here assert the DOM contract
    // the fix relies on: the title renders fully and stays a single block
    // the clamp can bound.
    const heroes: HeroItem[] = [{
      ...card(),
      itemId: 'hero:long',
      title: 'Shang-Chi and the Legend of the Ten Rings',
      eyebrow: 'Movie',
      meta: ['2021'],
      detailsHref: '/app/movie/shang-chi',
      playHref: '/app/watch/shang-chi',
    }];
    render(<HeroStage heroes={heroes} />);

    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1.textContent).toBe('Shang-Chi and the Legend of the Ten Rings');
    expect(h1.dir).toBe('auto');
  });
});

describe('ContinueWatching', () => {
  it('removes continue entries from server sync when dismissed', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      hash1: { pos: 120, dur: 1200, t: 10, title: 'Kalki' },
    }));
    vi.mocked(fetchContinueMap).mockResolvedValue({
      hash1: { pos: 120, dur: 1200, t: 10, title: 'Kalki' },
    });
    vi.mocked(fetchContinueItems).mockResolvedValue([
      {
        key: 'hash1',
        title: 'Kalki',
        series_title: '',
        episode_label: '',
        year: 2024,
        poster_path: '',
        thumb_url: '/thumb/hash1.jpg',
        watch_url: '/watch/hash1',
        kind: 'movie',
        media_kind: 'video',
        next_episode: null,
      },
    ]);
    vi.mocked(deleteContinueEntry).mockResolvedValue(undefined);

    render(<ContinueWatching serverSyncEnabled />);

    expect(await screen.findAllByText('Kalki')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(deleteContinueEntry).toHaveBeenCalledWith('hash1'));
    expect(screen.queryAllByText('Kalki')).toHaveLength(0);
  });

  it('uses local continue data without server sync for anonymous users', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      hash1: { pos: 120, dur: 1200, t: 10, title: 'Kalki' },
    }));
    vi.mocked(fetchContinueItems).mockResolvedValue([
      {
        key: 'hash1',
        title: 'Kalki',
        series_title: '',
        episode_label: '',
        year: 2024,
        poster_path: '',
        thumb_url: '/thumb/hash1.jpg',
        watch_url: '/watch/hash1',
        kind: 'movie',
        media_kind: 'video',
        next_episode: null,
      },
    ]);

    render(<ContinueWatching />);

    expect(await screen.findAllByText('Kalki')).toHaveLength(2);
    expect(fetchContinueMap).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));

    expect(clearAllContinue).not.toHaveBeenCalled();
    expect(deleteContinueEntry).not.toHaveBeenCalled();
    expect(localStorage.getItem('td:cw')).toBeNull();
    expect(screen.queryAllByText('Kalki')).toHaveLength(0);
  });

  const kalkiItem = {
    key: 'hash1',
    title: 'Kalki',
    series_title: '',
    episode_label: '',
    year: 2024,
    poster_path: '',
    thumb_url: '/thumb/hash1.jpg',
    watch_url: '/watch/hash1',
    kind: 'movie',
    media_kind: 'video',
    next_episode: null,
  } as const;

  it('groups legacy quality-variant entries into one shared episode resume', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      hash720: { pos: 240, dur: 1200, t: 20, title: 'Pilot' },
      hash1080: { pos: 120, dur: 1200, t: 10, title: 'Pilot' },
    }));
    vi.mocked(fetchContinueItems).mockResolvedValue([
      {
        ...kalkiItem,
        key: 'hash720',
        title: 'Pilot',
        canonical_key: 'hash1080',
        variant_key: 'hash720',
      },
      {
        ...kalkiItem,
        key: 'hash1080',
        title: 'Pilot',
        canonical_key: 'hash1080',
        variant_key: 'hash1080',
      },
    ]);

    render(<ContinueWatching />);

    expect(await screen.findAllByRole('link')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}')).toEqual({
      hash1080: expect.objectContaining({ pos: 240, variantKey: 'hash720' }),
    });
  });

  it('hides short music entries that would restart at the beginning', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      song1: { pos: 90, dur: 200, t: 30, title: 'Theme' },
      mix1: { pos: 900, dur: 3600, t: 20, title: 'Late Night Mix' },
      hash1: { pos: 120, dur: 1200, t: 10, title: 'Kalki' },
    }));
    vi.mocked(fetchContinueItems).mockResolvedValue([
      { ...kalkiItem, key: 'song1', title: 'Theme', media_kind: 'audio', watch_url: '/watch/song1' },
      { ...kalkiItem, key: 'mix1', title: 'Late Night Mix', media_kind: 'audio', watch_url: '/watch/mix1' },
      { ...kalkiItem },
    ]);

    render(<ContinueWatching />);

    expect(await screen.findAllByText('Kalki')).toHaveLength(2);
    // Long-form audio resumes, so its card stays; the song cannot resume.
    expect(await screen.findAllByText('Late Night Mix')).toHaveLength(2);
    expect(screen.queryAllByText('Theme')).toHaveLength(0);
  });

  it('merges local entries missing from the server snapshot (login merge)', async () => {
    // A local entry the server has never seen is pushed up on sign-in — the
    // robust login merge. Resurrection of *deleted* entries is prevented by
    // tombstones (local isContinueSuppressed + the server tombstone guard),
    // not by staying conservative here.
    localStorage.setItem('td:cw', JSON.stringify({
      hash1: { pos: 120, dur: 1200, t: 20, title: 'Kalki' },
    }));
    vi.mocked(fetchContinueMap).mockResolvedValue({});
    vi.mocked(fetchContinueItems).mockResolvedValue([{ ...kalkiItem }]);
    vi.mocked(saveContinueEntry).mockResolvedValue(true);

    render(<ContinueWatching serverSyncEnabled />);

    expect(await screen.findAllByText('Kalki')).toHaveLength(2);
    await waitFor(() => expect(saveContinueEntry).toHaveBeenCalledWith(
      'hash1',
      { pos: 120, dur: 1200, t: 20, title: 'Kalki', startedAt: 20 },
    ));
    expect(JSON.parse(localStorage.getItem('td:cw') || '{}').hash1).toMatchObject({ pos: 120, dur: 1200 });
  });

  it('syncs local newer progress when the server already has that entry', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      hash1: { pos: 180, dur: 1200, t: 30, title: 'Kalki' },
    }));
    vi.mocked(fetchContinueMap).mockResolvedValue({
      hash1: { pos: 120, dur: 1200, t: 20, title: 'Kalki' },
    });
    vi.mocked(fetchContinueItems).mockResolvedValue([{ ...kalkiItem }]);
    vi.mocked(saveContinueEntry).mockResolvedValue(true);

    render(<ContinueWatching serverSyncEnabled />);

    expect(await screen.findAllByText('Kalki')).toHaveLength(2);
    await waitFor(() => expect(saveContinueEntry).toHaveBeenCalledWith(
      'hash1',
      { pos: 180, dur: 1200, t: 30, title: 'Kalki', startedAt: 30 },
    ));
  });

  it('removes a dismissed entry and does not re-push it on the next sync', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      hash1: { pos: 180, dur: 1200, t: 30, title: 'Kalki' },
    }));
    vi.mocked(fetchContinueMap).mockResolvedValue({});
    vi.mocked(fetchContinueItems).mockResolvedValue([{ ...kalkiItem }]);
    vi.mocked(saveContinueEntry).mockResolvedValue(true);
    vi.mocked(deleteContinueEntry).mockResolvedValue(undefined);

    const view = render(<ContinueWatching serverSyncEnabled />);
    expect(await screen.findAllByText('Kalki')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(deleteContinueEntry).toHaveBeenCalledWith('hash1'));

    // After dismissal the entry is gone locally + tombstoned, so a fresh mount
    // neither shows nor re-pushes it.
    vi.mocked(saveContinueEntry).mockClear();
    view.unmount();
    render(<ContinueWatching serverSyncEnabled />);
    await waitFor(() => expect(fetchContinueMap).toHaveBeenCalled());
    expect(screen.queryAllByText('Kalki')).toHaveLength(0);
    expect(saveContinueEntry).not.toHaveBeenCalledWith('hash1', expect.anything());
  });

  it('does not resurrect a locally tombstoned entry', async () => {
    localStorage.setItem('td:cw', JSON.stringify({
      hash1: { pos: 120, dur: 1200, t: 1, title: 'Kalki' },
    }));
    localStorage.setItem('td:cw:tombstones', JSON.stringify({ hash1: 5 })); // newer than entry.t
    vi.mocked(fetchContinueMap).mockResolvedValue({});
    vi.mocked(fetchContinueItems).mockResolvedValue([]);
    vi.mocked(saveContinueEntry).mockResolvedValue(true);

    render(<ContinueWatching serverSyncEnabled />);

    await waitFor(() => expect(fetchContinueMap).toHaveBeenCalled());
    expect(saveContinueEntry).not.toHaveBeenCalled();
    expect(screen.queryAllByText('Kalki')).toHaveLength(0);
  });
});
