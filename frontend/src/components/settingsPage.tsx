import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AMBIENT_DELAY_MS,
  SETTINGS_DEFAULTS,
  resetSettings,
  updateSetting,
  useSettings,
} from '../utils/settings';
import type { AppSettings, SettingsKey } from '../utils/settings';

type Choice<K extends SettingsKey> = {
  value: AppSettings[K];
  label: string;
  hint: string;
};

interface ToggleRow {
  kind: 'toggle';
  key: SettingsKey;
  title: string;
  description: string;
}

interface ChoiceRow {
  kind: 'choice';
  key: SettingsKey;
  title: string;
  description: string;
  choices: Choice<SettingsKey>[];
}

type SettingsRow = ToggleRow | ChoiceRow;

const SECTIONS: { id: string; label: string; rows: SettingsRow[] }[] = [
  {
    id: 'playback',
    label: 'Playback',
    rows: [
      { kind: 'toggle', key: 'autoSkipIntro', title: 'Auto-skip intro', description: 'Jumps past the opening seconds of episodes without waiting for the skip button.' },
      { kind: 'toggle', key: 'autoplayNext', title: 'Autoplay next', description: 'Count down and play the next episode when one ends.' },
      { kind: 'toggle', key: 'keyboardShortcuts', title: 'Keyboard shortcuts', description: 'Space plays, J/L seek 10 seconds, M mutes, F fullscreens, C toggles captions.' },
    ],
  },
  {
    id: 'appearance',
    label: 'Appearance',
    rows: [
      { kind: 'toggle', key: 'ambience', title: 'Ambience', description: "Lets the page glow in the artwork's colors." },
      {
        kind: 'choice',
        key: 'ambienceIntensity',
        title: 'Ambience intensity',
        description: 'How strongly the page picks up the artwork.',
        choices: [
          { value: 'subtle', label: 'Subtle', hint: 'A faint tint' },
          { value: 'standard', label: 'Standard', hint: 'Balanced glow' },
          { value: 'vivid', label: 'Vivid', hint: 'Full colour' },
        ],
      },
    ],
  },
  {
    id: 'screensaver',
    label: 'Screensaver',
    rows: [
      { kind: 'toggle', key: 'ambientMode', title: 'Ambient mode', description: 'After sitting idle, the screen dims into library artwork with a clock. Any input wakes it.' },
      {
        kind: 'choice',
        key: 'ambientDelay',
        title: 'Starts after',
        description: 'How long the page sits idle before the screensaver starts.',
        choices: [
          { value: 'quick', label: '1 min', hint: 'Quick' },
          { value: 'standard', label: '2½ min', hint: 'Standard' },
          { value: 'later', label: '5 min', hint: 'Later' },
        ],
      },
    ],
  },
];

function isChoiceValue(row: ChoiceRow, value: unknown): value is AppSettings[SettingsKey] {
  return row.choices.some((choice) => choice.value === value);
}

function ChoicePills({ row }: { row: ChoiceRow }) {
  const settings = useSettings();
  const current = settings[row.key];
  return (
    <div className="settings-choices" role="radiogroup" aria-label={row.title}>
      {row.choices.map((choice) => {
        const on = current === choice.value;
        return (
          <button
            key={String(choice.value)}
            type="button"
            role="radio"
            aria-checked={on}
            className={`settings-choice${on ? ' is-on' : ''}`}
            onClick={() => {
              if (!on && isChoiceValue(row, choice.value)) updateSetting(row.key, choice.value);
            }}
          >
            <b>{choice.label}</b>
            <small>{choice.hint}</small>
          </button>
        );
      })}
    </div>
  );
}

function SettingsRowView({ row }: { row: SettingsRow }) {
  const settings = useSettings();
  const active = settings[row.key];
  return (
    <div className={`settings-row${row.kind === 'choice' ? ' is-stack' : ''}`}>
      <div className="settings-row-copy">
        <p className="settings-row-title">{row.title}</p>
        <p className="settings-row-description">{row.description}</p>
      </div>
      {row.kind === 'toggle' ? (
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(active)}
          aria-label={row.title}
          className={`settings-toggle${active ? ' is-on' : ''}`}
          onClick={() => updateSetting(row.key, !active as never)}
        >
          <span className="settings-toggle-knob" aria-hidden="true" />
        </button>
      ) : (
        <ChoicePills row={row} />
      )}
    </div>
  );
}

export function SettingsPage() {
  const settings = useSettings();
  const [activeSection, setActiveSection] = useState(SECTIONS[0].id);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  // #settings?go=<section> scrolls straight to that section (deep links).
  const go = useMemo(() => new URLSearchParams(window.location.search).get('go'), []);

  useEffect(() => {
    document.title = 'Settings · TeleDirect';
    return () => {
      document.title = 'TeleDirect';
    };
  }, []);

  useEffect(() => {
    if (!go || !/^[a-z]+$/.test(go)) return;
    const target = sectionRefs.current.get(go);
    if (target) target.scrollIntoView({ block: 'start' });
  }, [go]);

  // Scroll-spy: pick the last section whose headline has crossed the upper
  // third of the viewport. An IntersectionObserver band fails here because
  // the page clamps at max scroll — the last section's top never reaches the
  // band (scroll-margin holds it ~140px down), so it could never activate.
  useEffect(() => {
    const measure = () => {
      const line = window.innerHeight * 0.35;
      let current = SECTIONS[0].id;
      for (const { id } of SECTIONS) {
        const el = sectionRefs.current.get(id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= line) current = id;
      }
      // At (or near) the bottom of the page the last section is as far as the
      // scroll can show it — activate it regardless of the headline line.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
        current = SECTIONS[SECTIONS.length - 1].id;
      }
      setActiveSection(current);
    };
    measure();
    window.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, []);

  const dirty = JSON.stringify(settings) !== JSON.stringify(SETTINGS_DEFAULTS);

  return (
    <main className="hub-main settings-page" aria-labelledby="settings-heading">
      <div className="settings-wrap">
        <header className="settings-header">
          <h1 id="settings-heading">Settings</h1>
          <p>Saved automatically on this device.</p>
        </header>
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Settings sections">
            {SECTIONS.map((section) => (
              <a
                key={section.id}
                href={`#settings-section-${section.id}`}
                aria-current={activeSection === section.id}
                onClick={(event) => {
                  event.preventDefault();
                  sectionRefs.current.get(section.id)?.scrollIntoView({ block: 'start' });
                }}
              >
                {section.label}
              </a>
            ))}
            {dirty && (
              <button type="button" className="settings-reset" onClick={resetSettings}>
                Reset to defaults
              </button>
            )}
          </nav>
          <div className="settings-body">
            {SECTIONS.map((section) => (
              <section
                key={section.id}
                id={section.id}
                ref={(el) => {
                  if (el) sectionRefs.current.set(section.id, el);
                  else sectionRefs.current.delete(section.id);
                }}
                className="settings-section"
                aria-labelledby={`settings-section-${section.id}-label`}
              >
                <h2 id={`settings-section-${section.id}-label`}>{section.label}</h2>
                <div className="settings-card">
                  {section.rows.map((row) => (
                    <SettingsRowView key={row.key} row={row} />
                  ))}
                </div>
              </section>
            ))}
            <p className="settings-footnote">
              Ambient mode starts after{' '}
              {AMBIENT_DELAY_MS[settings.ambientDelay] / 60_000} minute
              {AMBIENT_DELAY_MS[settings.ambientDelay] === 60_000 ? '' : 's'} of idle time and never
              plays over audio.
            </p>
          </div>
        </div>
      </div>
    </main>
  );
}
