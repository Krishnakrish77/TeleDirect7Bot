import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { SettingsPage } from './settingsPage';
import { getSetting, resetSettingsCacheForTests, updateSetting } from '../utils/settings';

beforeEach(() => {
  localStorage.clear();
  resetSettingsCacheForTests();
});

describe('SettingsPage', () => {
  it('renders every section with toggles reflecting current settings', () => {
    updateSetting('autoSkipIntro', false);
    render(<SettingsPage />);

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    for (const label of ['Auto-skip intro', 'Autoplay next', 'Keyboard shortcuts', 'Ambience', 'Ambient mode']) {
      expect(screen.getByRole('switch', { name: label })).toBeTruthy();
    }
    expect(screen.getByRole('switch', { name: 'Auto-skip intro' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('switch', { name: 'Autoplay next' }).getAttribute('aria-checked')).toBe('true');
  });

  it('toggles write to the shared store immediately', () => {
    render(<SettingsPage />);

    fireEvent.click(screen.getByRole('switch', { name: 'Ambient mode' }));

    expect(getSetting('ambientMode')).toBe(true);
    expect(screen.getByRole('switch', { name: 'Ambient mode' }).getAttribute('aria-checked')).toBe('true');
  });

  it('persists to localStorage for the next session', () => {
    render(<SettingsPage />);

    fireEvent.click(screen.getByRole('switch', { name: 'Keyboard shortcuts' }));

    expect(JSON.parse(localStorage.getItem('td:settings') || '{}').keyboardShortcuts).toBe(false);
  });

  it('choice rows update their pill group (ambience intensity)', () => {
    render(<SettingsPage />);

    const group = screen.getByRole('radiogroup', { name: 'Ambience intensity' });
    const vivid = Array.from(group.querySelectorAll('[role="radio"]')).find((el) => el.textContent?.includes('Vivid')) as HTMLElement;
    expect(group.getAttribute('aria-labelledby') || group.getAttribute('aria-label')).toBeTruthy();
    fireEvent.click(vivid);

    expect(getSetting('ambienceIntensity')).toBe('vivid');
  });

  it('deep link ?go=<section> scrolls to that section', () => {
    window.history.replaceState(null, '', '/settings?go=screensaver');
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = function scrollIntoViewMock() {
      scrolled.push(this);
    };

    render(<SettingsPage />);

    expect(scrolled.some((el) => el.id === 'screensaver')).toBe(true);
    window.history.replaceState(null, '', '/settings');
  });

  it('offers reset only when settings differ from defaults, and reset restores them', () => {
    updateSetting('ambience', false);
    render(<SettingsPage />);
    expect(screen.getByRole('button', { name: 'Reset to defaults' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));

    expect(getSetting('ambience')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).toBeNull();
  });
});
