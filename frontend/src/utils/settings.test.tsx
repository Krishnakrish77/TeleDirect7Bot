import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  AMBIENT_DELAY_MS,
  SETTINGS_DEFAULTS,
  getSetting,
  resetSettings,
  resetSettingsCacheForTests,
  updateSetting,
  useSettings,
} from './settings';

function Probe() {
  const settings = useSettings();
  return (
    <div>
      <span data-testid="ambience">{String(settings.ambience)}</span>
      <span data-testid="delay">{settings.ambientDelay}</span>
      <span data-testid="autoplay">{String(settings.autoplayNext)}</span>
    </div>
  );
}

beforeEach(() => {
  localStorage.clear();
  resetSettingsCacheForTests();
});

describe('settings store', () => {
  it('returns defaults when storage is empty', () => {
    expect(getSetting('autoSkipIntro')).toBe(SETTINGS_DEFAULTS.autoSkipIntro);
    expect(getSetting('ambientDelay')).toBe('standard');
  });

  it('persists updates and notifies subscribers in the same tab', () => {
    render(<Probe />);
    expect(screen.getByTestId('autoplay').textContent).toBe('true');

    act(() => updateSetting('autoplayNext', false));

    expect(JSON.parse(localStorage.getItem('td:settings') || '{}').autoplayNext).toBe(false);
    expect(screen.getByTestId('autoplay').textContent).toBe('false');
  });

  it('round-trips every key through localStorage', () => {
    updateSetting('ambience', false);
    updateSetting('ambienceIntensity', 'vivid');
    updateSetting('ambientMode', true);
    updateSetting('ambientDelay', 'later');
    updateSetting('keyboardShortcuts', false);
    updateSetting('autoSkipIntro', false);

    resetSettingsCacheForTests();

    expect(getSetting('ambience')).toBe(false);
    expect(getSetting('ambienceIntensity')).toBe('vivid');
    expect(getSetting('ambientMode')).toBe(true);
    expect(getSetting('ambientDelay')).toBe('later');
    expect(getSetting('keyboardShortcuts')).toBe(false);
    expect(getSetting('autoSkipIntro')).toBe(false);
  });

  it('drops unknown keys and invalid choice values instead of trusting storage', () => {
    localStorage.setItem('td:settings', JSON.stringify({
      ambience: 'yes', // wrong type
      ambienceIntensity: 'BLINDING', // not a choice
      ambientDelay: 90, // not a choice
      evil: 'payload',
      autoplayNext: false, // valid
    }));
    resetSettingsCacheForTests();

    expect(getSetting('ambience')).toBe(true);
    expect(getSetting('ambienceIntensity')).toBe('standard');
    expect(getSetting('ambientDelay')).toBe('standard');
    expect(getSetting('autoplayNext')).toBe(false);
    // The next write persists only sanitized keys, never the junk.
    updateSetting('ambience', false);
    expect(localStorage.getItem('td:settings')).not.toContain('evil');
    expect(localStorage.getItem('td:settings')).not.toContain('BLINDING');
  });

  it('survives corrupt storage and falls back to defaults', () => {
    localStorage.setItem('td:settings', '{not json');
    expect(getSetting('ambience')).toBe(true);
  });

  it('migrates the legacy td:videoAutoplay key once', () => {
    localStorage.setItem('td:videoAutoplay', '0');
    expect(getSetting('autoplayNext')).toBe(false);
  });

  it('reset restores every default', () => {
    updateSetting('ambience', false);
    resetSettings();
    expect(getSetting('ambience')).toBe(true);
    expect(getSetting('ambientMode')).toBe(false);
  });

  it('keeps working when storage is unavailable', () => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new Error('quota'); };
    try {
      updateSetting('ambience', false);
      expect(getSetting('ambience')).toBe(false);
    } finally {
      Storage.prototype.setItem = setItem;
    }
  });

  it('maps delay choices to increasing idle times', () => {
    expect(AMBIENT_DELAY_MS.quick).toBeLessThan(AMBIENT_DELAY_MS.standard);
    expect(AMBIENT_DELAY_MS.standard).toBeLessThan(AMBIENT_DELAY_MS.later);
  });
});
