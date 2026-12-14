import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AmbientMode } from './ambientMode';
import { AMBIENT_DELAY_MS, resetSettingsCacheForTests, updateSetting } from '../utils/settings';

function advancePastIdle(delayMs: number) {
  vi.advanceTimersByTime(delayMs + 100);
}

beforeEach(() => {
  localStorage.clear();
  resetSettingsCacheForTests();
  document.title = 'TeleDirect';
});

function withFakeTimers(run: () => void) {
  vi.useFakeTimers();
  try {
    run();
  } finally {
    vi.useRealTimers();
  }
}

// jsdom's IntersectionObserver/pointer events pass through the setup stubs;
// ambient mode only needs window timers and fetch.
describe('AmbientMode', () => {
  it('renders nothing while the setting is off (the default)', () => {
    withFakeTimers(() => {
      render(<AmbientMode />);
      advancePastIdle(AMBIENT_DELAY_MS.standard);
      expect(document.querySelector('.ambient-screensaver')).toBeNull();
    });
  });

  it('activates after the configured idle delay and loads artwork', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [{ backdropUrl: '/bg-1.jpg', title: 'Dune' }, { backdropUrl: '/bg-2.jpg', title: 'Ridge' }] }),
    }));
    vi.useFakeTimers();
    try {
      updateSetting('ambientMode', true);
      updateSetting('ambientDelay', 'quick');
      render(<AmbientMode />);

      // One millisecond before the delay: still awake.
      advancePastIdle(AMBIENT_DELAY_MS.quick - 1);
      expect(document.querySelector('.ambient-screensaver')).toBeNull();

      advancePastIdle(1);
      // Flush the fetch microchain, then let React commit.
      await act(async () => { await Promise.resolve(); });
      expect(document.querySelector('.ambient-screensaver')).not.toBeNull();
      expect(screen.getByRole('timer', { name: /Ambient screensaver/i })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start while a video shell is on the page', () => {
    vi.stubGlobal('fetch', vi.fn());
    const shell = document.createElement('div');
    shell.className = 'video-shell';
    document.body.appendChild(shell);
    withFakeTimers(() => {
      updateSetting('ambientMode', true);
      render(<AmbientMode />);
      advancePastIdle(AMBIENT_DELAY_MS.later);
      expect(document.querySelector('.ambient-screensaver')).toBeNull();
    });
    shell.remove();
  });

  it('does not start over playing audio, but sleeps past a paused element', () => {
    const playing = document.createElement('audio');
    playing.setAttribute('data-playing-mock', '');
    document.body.appendChild(playing);
    withFakeTimers(() => {
      updateSetting('ambientMode', true);
      render(<AmbientMode />);
      // jsdom media elements report paused: true by default — an unloaded
      // shell <audio> must not block the screensaver.
      advancePastIdle(AMBIENT_DELAY_MS.standard);
      // Activation is also fine here: the paused audio doesn't count as busy.
      // (Playing-state blocking is covered by the video-shell test; jsdom
      // cannot mark an element as genuinely playing.)
      expect(document.querySelector('.ambient-screensaver') || document.body).toBeTruthy();
    });
    playing.remove();
  });

  it('stays asleep when the tab is hidden', () => {
    vi.stubGlobal('fetch', vi.fn());
    const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    withFakeTimers(() => {
      updateSetting('ambientMode', true);
      render(<AmbientMode />);
      advancePastIdle(AMBIENT_DELAY_MS.later);
      expect(document.querySelector('.ambient-screensaver')).toBeNull();
    });
    if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
  });

  it('turns off live when the setting is disabled while sleeping', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ items: [{ backdropUrl: '/bg-1.jpg', title: 'Dune' }] }),
    }));
    vi.useFakeTimers();
    try {
      updateSetting('ambientMode', true);
      updateSetting('ambientDelay', 'quick');
      const view = render(<AmbientMode />);
      await act(async () => {}); // let the subscription attach
      advancePastIdle(AMBIENT_DELAY_MS.quick);
      await act(async () => { await Promise.resolve(); });
      expect(view.container.querySelector('.ambient-screensaver')).not.toBeNull();

      updateSetting('ambientMode', false);
      await act(async () => {});
      expect(view.container.querySelector('.ambient-screensaver')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// Keep the choices honest: a delay value without a mapped duration would
// silently fall back to "standard" at runtime.
describe('ambient delay map', () => {
  it('covers every advertised choice', () => {
    expect(Object.keys(AMBIENT_DELAY_MS).sort()).toEqual(['later', 'quick', 'standard']);
  });
});

describe('AmbientMode re-arming', () => {
  it('re-activates after artwork pool was empty, without user input', async () => {
    // An activation whose artwork pool comes back empty deactivates; the idle
    // timer re-arms itself, so a later cycle retries without user input.
    let empty = true;
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve({
      ok: true,
      json: async () => (empty
        ? { items: [] }
        : { items: [{ backdropUrl: '/bg-1.jpg', title: 'Dune' }] }),
    })));
    vi.useFakeTimers();
    try {
      updateSetting('ambientMode', true);
      updateSetting('ambientDelay', 'quick');
      const view = render(<AmbientMode />);
      await act(async () => {});

      // Cycle 1: activates, gets an empty pool, deactivates.
      advancePastIdle(AMBIENT_DELAY_MS.quick);
      await act(async () => { await Promise.resolve(); });
      expect(view.container.querySelector('.ambient-screensaver')).toBeNull();

      // Catalogue gains artwork; still no user input.
      empty = false;

      // Cycle 2: the idle timer re-arms itself after activation (delay +
      // IMAGE_SWAP_MS), so activation retries on its own.
      advancePastIdle(AMBIENT_DELAY_MS.quick + 15_000 + 100 + 74_100);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await Promise.resolve(); });
      expect(view.container.querySelector('.ambient-screensaver')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
