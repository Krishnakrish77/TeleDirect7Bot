import { useEffect, useRef, useState } from 'react';
import { AMBIENT_DELAY_MS, useSettings } from '../utils/settings';

const IMAGE_SWAP_MS = 14_000;

type Artwork = { src: string; title: string };

/**
 * Idle screensaver: after the configured delay with no input, dim the page
 * into slowly cycling artwork with a clock. Any pointer/key activity wakes
 * it. Never starts while media is playing, a video is open, or the tab is
 * hidden (the player has its own still-watching flow).
 */
export function AmbientMode() {
  const settings = useSettings();
  const [active, setActive] = useState(false);
  const [artwork, setArtwork] = useState<Artwork[]>([]);
  const [index, setIndex] = useState(0);
  const activityTimerRef = useRef<number | null>(null);
  const swapTimerRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  activeRef.current = active;

  useEffect(() => {
    if (!settings.ambientMode) {
      setActive(false);
      return;
    }
    const wakeTargets: (keyof WindowEventMap)[] = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'];

    const scheduleSleep = () => {
      if (activityTimerRef.current !== null) window.clearTimeout(activityTimerRef.current);
      if (activeRef.current) setActive(false);
      const delay = AMBIENT_DELAY_MS[settings.ambientDelay];
      activityTimerRef.current = window.setTimeout(() => {
        // Only media that is actually playing blocks the screensaver — the
        // app shell keeps unloaded <audio> elements mounted permanently.
        const mediaBusy = Array.from(document.querySelectorAll('video, audio'))
          .some((el) => el instanceof HTMLMediaElement && !el.paused && !el.ended);
        if (document.hidden || document.querySelector('.video-shell') || mediaBusy) {
          // Busy now, but the user may still go idle: re-check on a short
          // cadence instead of dying until the next input event.
          activityTimerRef.current = window.setTimeout(scheduleSleep, 15_000);
          return;
        }
        setActive(true);
        // Keep cycling whether or not the artwork pool lands: a failed or
        // empty fetch deactivates, and this re-arm retries after the delay.
        activityTimerRef.current = window.setTimeout(scheduleSleep, delay + IMAGE_SWAP_MS);
      }, delay);
    };

    const onActivity = () => scheduleSleep();
    wakeTargets.forEach((type) => window.addEventListener(type, onActivity, { passive: true }));
    scheduleSleep();
    return () => {
      wakeTargets.forEach((type) => window.removeEventListener(type, onActivity));
      if (activityTimerRef.current !== null) window.clearTimeout(activityTimerRef.current);
    };
  }, [settings.ambientDelay, settings.ambientMode]);

  // Load the artwork pool once per activation; the hub API covers series and
  // movies in one call and every card carries a backdrop. A failed or empty
  // pool only deactivates; the idle timer's re-arm retries activation later.
  useEffect(() => {
    if (!active || artwork.length) return;
    let cancelled = false;
    fetch('/api/hub?view=series&limit=12')
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then((payload: { items?: { backdropUrl?: string; title?: string }[] }) => {
        if (cancelled) return;
        const pool = (payload.items || [])
          .filter((item) => item.backdropUrl)
          .map((item) => ({ src: item.backdropUrl as string, title: item.title || '' }));
        if (pool.length) setArtwork(pool);
        else setActive(false);
      })
      .catch(() => {
        if (!cancelled) setActive(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, artwork.length]);

  useEffect(() => {
    if (!active || artwork.length < 2) return undefined;
    swapTimerRef.current = window.setInterval(() => {
      setIndex((current) => (current + 1) % artwork.length);
    }, IMAGE_SWAP_MS);
    return () => {
      if (swapTimerRef.current !== null) window.clearInterval(swapTimerRef.current);
      swapTimerRef.current = null;
    };
  }, [active, artwork.length]);

  useEffect(() => {
    if (!active) return;
    document.title = 'Screensaver · TeleDirect';
    return () => {
      document.title = 'TeleDirect';
    };
  }, [active]);

  if (!settings.ambientMode || !active || !artwork.length) return null;
  const current = artwork[index % artwork.length];

  return (
    <div className="ambient-screensaver" role="timer" aria-label="Ambient screensaver. Press any key or move the pointer to wake.">
      {artwork.map((art, artIndex) => (
        <img
          key={art.src}
          src={art.src}
          alt=""
          className={`ambient-art${artIndex === index % artwork.length ? ' is-current' : ''}`}
          decoding="async"
        />
      ))}
      <div className="ambient-clock" aria-hidden="true">
        <AmbientClock title={current.title} />
      </div>
    </div>
  );
}

function AmbientClock({ title }: { title: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const label = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return (
    <>
      <strong>{label}</strong>
      {title && <span>{title}</span>}
    </>
  );
}
