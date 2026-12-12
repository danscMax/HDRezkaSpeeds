/**
 * Default settings builder for SettingsStore / SpeedStore.
 *
 * Pure data shapes (`Settings`, `Hotkey`, `SliderPosition`) live in
 * `src/app/contracts.ts` so `app/ports.ts` stays acyclic.
 */

import type { Lang, Settings, Site } from '../app/contracts';
import { defaultPresetsFor } from '../config';
import { DEFAULT_DIM_LEVEL } from '../screens/dim-screens';

/**
 * Built fresh per init from the detected language. Hotkeys mirror the
 * userscript defaults (Ctrl+C / Ctrl+V) so existing users feel no change.
 *
 * Second slot per action: Ctrl+Insert / Shift+Insert.
 */
export function defaultSettings(language: Lang, site?: Site): Settings {
  return {
    sliderPosition: 'right',
    rememberSpeed: true,
    language,
    hotkeys: {
      // v0.3.5: Alt+Period / Alt+Comma (a.k.a. Alt+. / Alt+,). One
      // modifier instead of two, matches the >/< speed convention from
      // VLC / mpv, doesn't conflict with YouTube's native > / < (which
      // requires Shift), and avoids the Alt+Shift collision with the
      // Windows Ru/En layout switcher that the previous Alt+Shift+Arrow
      // default had. Existing users keep their stored hotkeys via
      // mergeAndValidate; only fresh installs and Full-Reset users see
      // the new default. Insert keys kept as a secondary slot for HTPC
      // remotes (uncommon, harmless).
      speedUp: [
        { ctrl: false, shift: false, alt: true, meta: false, key: 'Period' },
        { ctrl: true, shift: false, alt: false, meta: false, key: 'Insert' },
      ],
      speedDown: [
        { ctrl: false, shift: false, alt: true, meta: false, key: 'Comma' },
        { ctrl: false, shift: true, alt: false, meta: false, key: 'Insert' },
      ],
      // FEAT-011: Alt+0 — one keypress back to normal speed. Safe combo
      // (browsers use Ctrl+0 for zoom-reset, not Alt+0).
      resetSpeed: [{ ctrl: false, shift: false, alt: true, meta: false, key: 'Digit0' }],
      // FEAT-012/014: unbound by default — power features the user opts
      // into from Settings → Shortcuts.
      toggleLast: [],
      seekForward: [],
      seekBack: [],
    },
    speedPresets: site ? [...defaultPresetsFor(site)] : [1, 1.5, 2],
    speedStep: 0.1,
    compactMode: false,
    rememberPerVideo: false,
    preservePitch: true,
    seekSeconds: 10,
    volumeBoost: 1,
    showTimeSaved: true,
    dimOtherScreens: false,
    dimLevel: DEFAULT_DIM_LEVEL,
    autoFollowMirrors: false,
  };
}
