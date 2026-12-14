import { useSyncExternalStore } from 'react';

// One versioned settings object in localStorage, broadcast to every listener
// with a `td:settings` event so pages update live (like the player toggles).
const STORAGE_KEY = 'td:settings';
const VERSION = 1;
export const SETTINGS_EVENT = 'td:settings-updated';

export interface AppSettings {
  // Playback
  autoSkipIntro: boolean;
  autoplayNext: boolean;
  // Player behaviour
  keyboardShortcuts: boolean;
  // Appearance
  ambience: boolean;
  ambienceIntensity: 'subtle' | 'standard' | 'vivid';
  // Idle
  ambientMode: boolean;
  ambientDelay: 'quick' | 'standard' | 'later';
}

export type SettingsKey = keyof AppSettings;

export const SETTINGS_DEFAULTS: Readonly<AppSettings> = {
  autoSkipIntro: true,
  autoplayNext: true,
  keyboardShortcuts: true,
  ambience: true,
  ambienceIntensity: 'standard',
  ambientMode: false,
  ambientDelay: 'standard',
};

export const AMBIENT_DELAY_MS: Record<AppSettings['ambientDelay'], number> = {
  quick: 60_000,
  standard: 150_000,
  later: 300_000,
};

const INTENSITY_VALUES: AppSettings['ambienceIntensity'][] = ['subtle', 'standard', 'vivid'];
const DELAY_VALUES: AppSettings['ambientDelay'][] = ['quick', 'standard', 'later'];

function coerce(raw: Record<string, unknown>): Partial<AppSettings> {
  const out: Partial<AppSettings> = {};
  for (const key of ['autoSkipIntro', 'autoplayNext', 'keyboardShortcuts', 'ambience', 'ambientMode'] as const) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  if (INTENSITY_VALUES.includes(raw.ambienceIntensity as AppSettings['ambienceIntensity'])) {
    out.ambienceIntensity = raw.ambienceIntensity as AppSettings['ambienceIntensity'];
  }
  if (DELAY_VALUES.includes(raw.ambientDelay as AppSettings['ambientDelay'])) {
    out.ambientDelay = raw.ambientDelay as AppSettings['ambientDelay'];
  }
  return out;
}

let cache: AppSettings | null = null;

/** Test seam: drop the in-memory cache so the next read reparses storage. */
export function resetSettingsCacheForTests(): void {
  cache = null;
}

function readSettings(): AppSettings {
  if (cache) return cache;
  let raw: Record<string, unknown> | null = null;
  try {
    raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
  } catch {
    raw = null;
  }
  // Legacy player toggle moves into the settings store; the old key is retired.
  let legacyAutoplay = SETTINGS_DEFAULTS.autoplayNext;
  if (!(raw && 'autoplayNext' in raw)) {
    try {
      legacyAutoplay = localStorage.getItem('td:videoAutoplay') !== '0';
    } catch {
      legacyAutoplay = true;
    }
  }
  const merged: AppSettings = {
    ...SETTINGS_DEFAULTS,
    ...(raw && typeof raw === 'object' ? coerce(raw) : {}),
    // The version marker is stored but never surfaced as a setting.
    ...(raw && typeof raw === 'object' && '_v' in raw ? {} : {}),
  };
  if (!(raw && 'autoplayNext' in raw)) merged.autoplayNext = legacyAutoplay;
  cache = merged;
  return merged;
}

function writeSettings(next: AppSettings): void {
  cache = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...next, _v: VERSION }));
  } catch {
    // Storage may be unavailable (private mode); the in-memory value still applies.
  }
  window.dispatchEvent(new Event(SETTINGS_EVENT));
}

export function getSetting<K extends SettingsKey>(key: K): AppSettings[K] {
  return readSettings()[key];
}

export function updateSetting<K extends SettingsKey>(key: K, value: AppSettings[K]): void {
  writeSettings({ ...readSettings(), [key]: value });
}

export function resetSettings(): void {
  writeSettings({ ...SETTINGS_DEFAULTS });
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(SETTINGS_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(SETTINGS_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

function getSnapshot(): AppSettings {
  return readSettings();
}

/** Re-render when any setting changes (same tab via event, other tabs via storage). */
export function useSettings(): AppSettings {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
