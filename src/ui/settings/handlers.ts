/**
 * Settings modal handlers -- the only place outside the controller that
 * mutates settings. Every listener registers via ctx.cleanup so the
 * registry tears them down on dispose (audit C3).
 *
 * The host supplies the modal root and owns re-rendering. Tab switches use
 * its callback to move focus to the selected tab in the newly rendered DOM.
 *
 * Ported from .user.js:4370-4615 (attachSettingsHandlers).
 */

import { browser } from 'wxt/browser';
import type { AppContext } from '../../app/context';
import type { Hotkey, SliderPosition } from '../../app/contracts';
import { defaultPresetsFor } from '../../config';
import type { Lang } from '../../i18n/dict';
import { NEEDS_SCREEN_CALIBRATION } from '../../screens/dim-screens';
import { captureHotkey, formatHotkey, isBrowserReservedCombo } from '../../speed/hotkeys';
import { applyVolumeBoost, clampBoost } from '../../speed/volume-boost';
import {
  type AddMirrorResult,
  MAX_USER_MIRRORS,
  type MirrorRejectReason,
} from '../../storage/mirrors-store';
import { defaultSettings } from '../../storage/types';
import { exportSettingsToFile, openImportPicker } from './export-import';
import type { HotkeyAction } from './hotkey-block';
import type { ActiveTab } from './modal';

/** All hotkey actions a settings row can address. Used to validate the
 *  data-* attributes coming back from the DOM. */
const HOTKEY_ACTIONS: readonly HotkeyAction[] = [
  'speedUp',
  'speedDown',
  'resetSpeed',
  'toggleLast',
  'seekForward',
  'seekBack',
];

function asHotkeyAction(raw: string | undefined): HotkeyAction | undefined {
  return HOTKEY_ACTIONS.includes(raw as HotkeyAction) ? (raw as HotkeyAction) : undefined;
}

/** Live hotkeys with the optional actions normalised to arrays. */
function hotkeyArrayOf(
  hotkeys: { [K in HotkeyAction]?: readonly Hotkey[] },
  action: HotkeyAction,
): readonly Hotkey[] {
  return hotkeys[action] ?? [];
}

/**
 * Open the in-extension feedback page in a new tab.
 *
 * Audit 2026-05-11: route through the background SW. From content-
 * script context, `window.open(chrome-extension://feedback.html)` is
 * silently dropped — the page's window (origin hdrezka.ag /
 * rezka.ag / etc.) is the navigation initiator and the target URL
 * is not in `web_accessible_resources`, so the browser refuses.
 * Asking the background SW to call `browser.tabs.create` works
 * because the SW is allowed to open extension URLs without the
 * `tabs` permission.
 *
 * From the toolbar popup the same handler runs but the popup's own
 * origin matches the extension's, so the indirection is technically
 * unnecessary there. We use it uniformly to keep one call path.
 */
function openFeedbackPage(attachDiagnostics = false): void {
  // UX-029: ?attach=1 tells feedback.html to pre-enable the
  // "attach diagnostic report" checkbox.
  const path = attachDiagnostics ? '/feedback.html?attach=1' : '/feedback.html';
  void browser.runtime
    .sendMessage({ type: 'open-extension-page', path })
    .then((res: unknown) => {
      const ok = !!(res && typeof res === 'object' && (res as { ok?: boolean }).ok);
      if (!ok) {
        console.warn('[HDREZKA-SPEEDS] background did not open feedback tab', res);
      }
    })
    .catch((e: unknown) => {
      console.warn('[HDREZKA-SPEEDS] Failed to open feedback page', e);
    });
}

export interface SettingsHandlersDeps {
  /** Update which tab is rendered next time. The host re-renders. */
  setActiveTab: (tab: ActiveTab) => void;
  /** Re-render synchronously and return the current menu root. */
  rerender: () => Element;
  /** Discovery cache + diag actions delegate to these. */
  onDiag: (action: 'recheck' | 'copy' | 'purge-cache' | 'full-reset') => void;
  /** Optional toggles for KillSwitch (Wave 1.9). */
  setDiscoveryEnabled?: (on: boolean) => void;
  setHealthCheckEnabled?: (on: boolean) => void;
  /** User-mirror actions (Mirrors tab). The surface owns validation side
   *  effects: the popup impl requests the host permission, the in-player
   *  impl only writes storage. Each mutating call MUST refresh whatever
   *  snapshot the surface renders from before resolving — the handlers
   *  call deps.rerender() right after. */
  mirrors?: {
    add(rawInput: string): Promise<AddMirrorResult>;
    remove(host: string): Promise<void>;
    /** Popup-only: re-request the origin permission for a known host.
     *  Invoked synchronously from the click listener (user gesture). */
    grant?(host: string): Promise<boolean>;
    /** Popup-only: reload the active tab so the freshly-registered
     *  content script actually runs. */
    reloadCurrentTab?(): void;
    /** Popup-only: open a working HDRezka mirror in a new tab (last-known-
     *  good first). Used when no rezka tab is currently open. */
    openMirror?(): void;
    /** Popup-only: open a specific built-in mirror the user clicked (chip). */
    openHost?(host: string): void;
    /** Popup-only: toggle the broad "work on any mirror" opt-in. Requests
     *  the all-sites host permission (user gesture) and returns the FINAL
     *  state (false if the user denied). Called synchronously from the
     *  checkbox change event so the gesture survives. */
    setAutoFollow?(on: boolean): Promise<boolean>;
    /** Current list snapshot — exported alongside settings. */
    list(): readonly string[];
    /** Replace the whole list (settings import; raw = untrusted JSON). */
    replaceAll(hosts: unknown): Promise<void>;
  };
}

/** UX-026: inline error state on a field — red ring via .vs-input-error
 *  plus aria-invalid. Cleared as soon as the user edits the value. */
function flagInvalid(el: HTMLElement | null | undefined, on: boolean): void {
  if (!el) return;
  el.classList.toggle('vs-input-error', on);
  if (on) el.setAttribute('aria-invalid', 'true');
  else el.removeAttribute('aria-invalid');
}

const SELECTED_TAB = '[role="tab"][aria-selected="true"]';

/** Preserve keyboard focus when a storage update or probe replaces the settings DOM. */
export function captureSettingsFocus(root: Element): (menu: Element) => void {
  const active = root.ownerDocument.activeElement;
  let selector: string | undefined;
  if (active && root.contains(active)) {
    if (active.matches('[role="tab"]')) {
      selector = SELECTED_TAB;
    } else if (active instanceof HTMLInputElement && active.matches('.vs-toggle input[name]')) {
      selector = `.vs-toggle input[name="${CSS.escape(active.name)}"]`;
    }
  }
  return (menu) => {
    if (selector) menu.querySelector<HTMLElement>(selector)?.focus();
  };
}

export function attachSettingsHandlers(
  menuRoot: Element,
  ctx: AppContext,
  deps: SettingsHandlersDeps,
): void {
  // ----- Tabs -----
  const tabs = Array.from(menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-tab]'));
  const isEnabled = (tab: HTMLButtonElement): boolean =>
    !tab.matches(':disabled, [aria-disabled="true"]');
  const activateTab = (button: HTMLButtonElement): void => {
    const tab = button.dataset.vsTab as ActiveTab | undefined;
    if (!tab || !isEnabled(button)) return;
    if (button.getAttribute('aria-selected') === 'true') {
      button.focus();
      return;
    }
    deps.setActiveTab(tab);
    const currentMenu = deps.rerender();
    currentMenu.querySelector<HTMLElement>(SELECTED_TAB)?.focus();
  };

  for (const button of tabs) {
    ctx.cleanup.addEventListener(button, 'click', () => activateTab(button));
    ctx.cleanup.addEventListener(button, 'keydown', (rawEvent) => {
      const event = rawEvent as KeyboardEvent;
      const { key } = event;
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;

      event.preventDefault();
      event.stopPropagation();
      const enabled = tabs.filter(isEnabled);
      if (enabled.length === 0) return;

      let next: HTMLButtonElement;
      if (key === 'Home') {
        next = enabled[0]!;
      } else if (key === 'End') {
        next = enabled[enabled.length - 1]!;
      } else {
        const rtl = getComputedStyle(button).direction === 'rtl';
        const step = (key === 'ArrowRight') !== rtl ? 1 : -1;
        const index = enabled.indexOf(button);
        const start = index < 0 && step < 0 ? 0 : index;
        next = enabled[(start + step + enabled.length) % enabled.length]!;
      }
      activateTab(next);
    });
  }

  // ----- Slider position (segmented control) -----
  // preventDefault + stopPropagation match .user.js:4392-4393. Without
  // them, YouTube's body-level click delegation occasionally swallowed
  // the click before our async update completed (the panel-level
  // settingsMenu.stopPropagation runs AFTER us in capture order, so
  // handler-local stop is the safe place).
  for (const btn of Array.from(menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-pos]'))) {
    ctx.cleanup.addEventListener(btn, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const pos = btn.dataset.vsPos as SliderPosition | undefined;
      ctx.logger.info(`settings: sliderPosition click pos=${pos ?? '(missing)'}`);
      if (pos) {
        await ctx.settingsStore.update({ sliderPosition: pos });
        ctx.ui.applyLayout();
        // Audit 2026-05-09 perf P3: subscriber handles rerender.
      }
    });
  }

  // ----- Speed preset toggles -----
  //
  // Click a pill to add / remove that speed from the visible button row.
  // We refuse to leave the user with zero presets — clicking the last
  // active pill is a no-op (visual nudge only). The reset button below
  // restores the per-site defaults via defaultPresetsFor().
  for (const btn of Array.from(menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-preset]'))) {
    ctx.cleanup.addEventListener(btn, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const raw = btn.dataset.vsPreset;
      const value = raw ? parseFloat(raw) : NaN;
      if (!Number.isFinite(value)) return;
      const current = ctx.settingsStore.getKey('speedPresets') ?? [];
      const has = current.some((v) => Math.abs(v - value) < 0.005);
      let next: number[];
      if (has) {
        if (current.length <= 1) {
          // Block "remove all" — keep at least one preset on the panel.
          ctx.ui.showNotification(ctx.i18n.t('toast.shortcut_min'), 'warn');
          return;
        }
        next = current.filter((v) => Math.abs(v - value) >= 0.005);
      } else {
        next = [...current, value].sort((a, b) => a - b);
      }
      await ctx.settingsStore.update({ speedPresets: next });
      // Audit 2026-05-09 perf P3: subscriber handles rerender.
    });
  }
  const presetReset = menuRoot.querySelector<HTMLButtonElement>('[data-vs-preset-reset]');
  if (presetReset) {
    ctx.cleanup.addEventListener(presetReset, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      // UX-025: confirm only when the click would actually discard a
      // customised list — resetting an already-default list stays silent.
      const defaults = [...defaultPresetsFor(ctx.site)];
      const current = ctx.settingsStore.getKey('speedPresets') ?? [];
      const differs = JSON.stringify([...current].sort()) !== JSON.stringify([...defaults].sort());
      if (differs && typeof window.confirm === 'function') {
        if (!window.confirm(ctx.i18n.t('confirm.reset_partial'))) return;
      }
      await ctx.settingsStore.update({ speedPresets: defaults });
      // Audit 2026-05-09 perf P3: subscriber handles rerender.
    });
  }

  // ----- Custom speed input (manual entry) -----
  //
  // The pool covers conventional values (0.5..4 in 0.25 steps); a power
  // user wanting 5x / 7x / 10x types it here. Validation gates:
  //   - finite, positive number (rejects '', NaN, negatives)
  //   - within the absolute soft cap [0.5, 10] regardless of site bounds
  //   - rounded to 2 decimals
  //   - not a duplicate of an existing preset (within 0.005)
  // On any failure we toast a localised reason and keep the input as-is
  // so the user can edit and retry.
  const presetInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-preset-input]');
  const presetAdd = menuRoot.querySelector<HTMLButtonElement>('[data-vs-preset-add]');
  const ABSOLUTE_MIN = 0.5;
  const ABSOLUTE_MAX = 10;
  async function trySubmitCustom(): Promise<void> {
    if (!presetInput) return;
    const raw = presetInput.value.trim();
    if (!raw) return; // empty submit — silent no-op
    const parsed = parseFloat(raw.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      flagInvalid(presetInput, true);
      ctx.ui.showNotification(ctx.i18n.t('toast.preset_invalid'), 'error');
      return;
    }
    if (parsed < ABSOLUTE_MIN || parsed > ABSOLUTE_MAX) {
      flagInvalid(presetInput, true);
      ctx.ui.showNotification(
        ctx.i18n.t('toast.preset_out_of_range', { min: ABSOLUTE_MIN, max: ABSOLUTE_MAX }),
        'error',
      );
      return;
    }
    const value = Math.round(parsed * 100) / 100;
    const current = ctx.settingsStore.getKey('speedPresets') ?? [];
    if (current.some((v) => Math.abs(v - value) < 0.005)) {
      flagInvalid(presetInput, true);
      ctx.ui.showNotification(ctx.i18n.t('toast.preset_duplicate'), 'warn');
      return;
    }
    flagInvalid(presetInput, false);
    const next = [...current, value].sort((a, b) => a - b);
    await ctx.settingsStore.update({ speedPresets: next });
    presetInput.value = '';
    // Audit 2026-05-09 perf P3: subscriber handles rerender.
  }
  if (presetAdd) {
    ctx.cleanup.addEventListener(presetAdd, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await trySubmitCustom();
    });
  }
  if (presetInput) {
    ctx.cleanup.addEventListener(presetInput, 'keydown', async (event) => {
      const ev = event as KeyboardEvent;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        await trySubmitCustom();
      }
    });
    // UX-026: editing clears the error ring immediately.
    ctx.cleanup.addEventListener(presetInput, 'input', () => {
      flagInvalid(presetInput, false);
    });
  }

  // ----- Slider range (Min / Max) -----
  //
  // Two number inputs that override the per-site slider bounds. Empty
  // input ⇒ "use site default" (we write `undefined` to settings, and
  // the panel falls back via resolveSliderRange()). Validation:
  //   - parse number; reject NaN/empty as "clear" (writes undefined)
  //   - within (0, 10] absolute caps
  //   - sliderMin must be < sliderMax (cross-field check)
  // The panel subscribes to settings and patches the live slider in-place
  // via setSliderRange — no rebuild needed.
  const sliderMinInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-slider-min]');
  const sliderMaxInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-slider-max]');
  const sliderRangeReset = menuRoot.querySelector<HTMLButtonElement>(
    '[data-vs-slider-range-reset]',
  );

  function parseSliderRangeValue(raw: string): number | undefined {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = parseFloat(trimmed.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 10) return undefined;
    return Math.round(parsed * 100) / 100;
  }

  async function commitSliderRange(): Promise<void> {
    const rawMin = sliderMinInput?.value ?? '';
    const rawMax = sliderMaxInput?.value ?? '';
    const min = parseSliderRangeValue(rawMin);
    const max = parseSliderRangeValue(rawMax);
    // Cross-field: if both present and min >= max, drop both with a toast.
    if (typeof min === 'number' && typeof max === 'number' && min >= max) {
      flagInvalid(sliderMinInput, true);
      flagInvalid(sliderMaxInput, true);
      ctx.ui.showNotification(ctx.i18n.t('toast.slider_range_invalid'), 'error');
      return;
    }
    flagInvalid(sliderMinInput, false);
    flagInvalid(sliderMaxInput, false);
    await ctx.settingsStore.update({ sliderMin: min, sliderMax: max });
  }

  if (sliderMinInput) {
    ctx.cleanup.addEventListener(sliderMinInput, 'change', () => {
      void commitSliderRange();
    });
    ctx.cleanup.addEventListener(sliderMinInput, 'input', () => {
      flagInvalid(sliderMinInput, false);
      flagInvalid(sliderMaxInput, false);
    });
  }
  if (sliderMaxInput) {
    ctx.cleanup.addEventListener(sliderMaxInput, 'change', () => {
      void commitSliderRange();
    });
    ctx.cleanup.addEventListener(sliderMaxInput, 'input', () => {
      flagInvalid(sliderMinInput, false);
      flagInvalid(sliderMaxInput, false);
    });
  }
  if (sliderRangeReset) {
    ctx.cleanup.addEventListener(sliderRangeReset, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await ctx.settingsStore.update({ sliderMin: undefined, sliderMax: undefined });
      // Audit 2026-05-09 perf P3: subscriber handles rerender.
    });
  }

  // ----- Language switcher -----
  for (const btn of Array.from(menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-lang]'))) {
    ctx.cleanup.addEventListener(btn, 'click', async () => {
      const lang = btn.dataset.vsLang as Lang | undefined;
      if (lang === 'en' || lang === 'ru') {
        await ctx.settingsStore.update({ language: lang });
        // Audit 2026-05-09 perf P3: subscriber handles rerender.
        ctx.ui.showNotification(ctx.i18n.t('toast.lang_switched'), 'info');
      }
    });
  }

  // ----- Behavior toggles -----
  attachToggle(menuRoot, ctx, 'remember-speed', 'rememberSpeed');
  // UX-031: compact mode re-applies layout immediately so the panel
  // collapses/expands without waiting for the next navigation.
  attachToggle(menuRoot, ctx, 'compact-mode', 'compactMode', () => {
    ctx.ui.applyLayout();
  });
  // FEAT-013: pitch preservation — applied on the next speed write.
  attachToggle(menuRoot, ctx, 'preserve-pitch', 'preservePitch');
  // FEAT-015: per-content speed memory.
  attachToggle(menuRoot, ctx, 'remember-per-video', 'rememberPerVideo');
  // FEAT-016: show/hide the "finish N earlier" badge. Panel subscribes to the
  // store and reflects the change live.
  attachToggle(menuRoot, ctx, 'show-time-saved', 'showTimeSaved');
  // FEAT-020: dim the other monitors in fullscreen. In Firefox the feature is
  // dead until the monitors have been probed, and "turn it on, nothing
  // happens, no error" is the worst possible outcome — so switching it ON
  // calibrates right away instead of relying on the user finding the button
  // further down the panel.
  attachToggle(menuRoot, ctx, 'dim-other-screens', 'dimOtherScreens', () => {
    if (!NEEDS_SCREEN_CALIBRATION) return;
    if (ctx.settingsStore.getKey('dimOtherScreens') !== true) return;
    void (async () => {
      const { browser: br } = await import('wxt/browser');
      const known = (await br.runtime.sendMessage({ type: 'vs:screen-map' }).catch(() => null)) as {
        screens?: number;
      } | null;
      if (typeof known?.screens === 'number' && known.screens > 1) return;
      // Windows are about to start flashing across the desktop. Say so BEFORE
      // it happens — an unexplained swarm of popups reads as a malfunction.
      if (typeof window.confirm === 'function') {
        if (!window.confirm(ctx.i18n.t('behavior.dim_screens.calibrate.confirm'))) {
          await ctx.settingsStore.update({ dimOtherScreens: false });
          return;
        }
      }
      ctx.ui.showNotification(ctx.i18n.t('behavior.dim_screens.calibrate.running'), 'info');
      const res = (await br.runtime
        .sendMessage({ type: 'vs:calibrate-screens' })
        .catch(() => null)) as { screens?: number } | null;
      const found = typeof res?.screens === 'number' ? res.screens : 0;
      ctx.ui.showNotification(
        ctx.i18n.t('behavior.dim_screens.calibrate.done').replace('{n}', String(found)),
        found > 1 ? 'info' : 'warn',
      );
    })();
  });

  const dimLevelInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-dim-level]');
  if (dimLevelInput) {
    ctx.cleanup.addEventListener(dimLevelInput, 'change', async () => {
      const parsed = parseFloat(dimLevelInput.value.replace(',', '.'));
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        flagInvalid(dimLevelInput, true);
        ctx.ui.showNotification(ctx.i18n.t('toast.preset_invalid'), 'error');
        return;
      }
      flagInvalid(dimLevelInput, false);
      await ctx.settingsStore.update({ dimLevel: Math.round(parsed) });
    });
    ctx.cleanup.addEventListener(dimLevelInput, 'input', () => {
      flagInvalid(dimLevelInput, false);
    });
  }

  // Firefox-only: probe for the attached monitors and cache the result. The
  // worker owns the sweep (only it can open windows); we just report back how
  // many screens it ended up with, since a "0 screens" outcome is the one
  // thing the user must see before wondering why nothing dims.
  const calibrateBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-dim-calibrate]');
  if (calibrateBtn) {
    const status = menuRoot.querySelector<HTMLElement>('[data-vs-dim-calibrate-status]');
    // Show what is on record BEFORE the user touches anything: "0 screens"
    // is the difference between "the feature is broken" and "press this".
    if (status) {
      void (async () => {
        const { browser: br } = await import('wxt/browser');
        const known = (await br.runtime
          .sendMessage({ type: 'vs:screen-map' })
          .catch(() => null)) as {
          screens?: number;
          last?: { wanted: number; placed: number; reason: string };
        } | null;
        if (typeof known?.screens !== 'number' || !status.isConnected) return;
        if (known.screens === 0) {
          status.textContent = ctx.i18n.t('behavior.dim_screens.calibrate.tip');
          return;
        }
        const found = ctx.i18n
          .t('behavior.dim_screens.calibrate.done')
          .replace('{n}', String(known.screens));
        // The outcome of the LAST fullscreen matters more than the count:
        // "3 screens found" together with "0 of 2 dimmed" is a different
        // problem from "3 screens found" alone, and the user can now see
        // which one they actually have.
        const last = known.last;
        // The one outcome the user can act on: we could not tell which monitor
        // the film is on, so nothing was dimmed rather than risk covering it.
        // Almost always a screen map recorded on a different layout.
        // The browser reported the probe window's own size as "the screen", so
        // the count above is fiction. Saying "1 monitor found" would send the
        // user hunting for a bug in us.
        if (last?.reason === 'spoofed-screen') {
          status.textContent = ctx.i18n.t('behavior.dim_screens.spoofed');
          return;
        }
        if (last?.reason === 'no-player-screen') {
          status.textContent = `${found} ${ctx.i18n.t('behavior.dim_screens.no_player_screen')}`;
          return;
        }
        status.textContent =
          last && last.reason !== 'ok'
            ? `${found} ${ctx.i18n
                .t('behavior.dim_screens.last_run')
                .replace('{placed}', String(last.placed))
                .replace('{wanted}', String(last.wanted))}`
            : found;
      })();
    }
    // Live progress of the sweep the button started: "12 of 35, ~2 s left"
    // over a thin accent bar, so the seconds of windows hopping across the
    // monitors read as work in progress, not as something going wrong.
    // Relayed by the content script from the worker (see index.ts).
    if (status) {
      const fill = document.createElement('span');
      fill.style.cssText =
        'display:block;height:100%;width:0%;border-radius:2px;background:var(--vs-accent,#00a1db);box-shadow:0 0 8px rgba(var(--vs-accent-rgb,0,161,219),0.6);transition:width .25s ease;';
      const track = document.createElement('span');
      track.style.cssText =
        'display:block;height:3px;margin-top:6px;border-radius:2px;background:var(--vs-menu-track-bg,rgba(255,255,255,0.08));overflow:hidden;';
      track.appendChild(fill);
      const line = document.createTextNode('');
      ctx.cleanup.addEventListener(window, 'vs:dim-sweep', (event) => {
        const d = (event as CustomEvent).detail as {
          done?: number;
          total?: number;
          s?: number;
          auto?: boolean;
          finished?: boolean;
        };
        if (d?.auto === true || d?.finished || !calibrateBtn.disabled || !d?.total) return;
        const text = ctx.i18n
          .t('behavior.dim_screens.sweep.progress')
          .replace('{done}', String(d.done ?? 0))
          .replace('{total}', String(d.total))
          .replace('{s}', String(d.s ?? 0));
        line.textContent = text;
        // Same elements for the whole sweep, so the width change animates.
        if (!track.isConnected) status.replaceChildren(line, track);
        fill.style.width = `${Math.round(((d.done ?? 0) / d.total) * 100)}%`;
      });
    }
    ctx.cleanup.addEventListener(calibrateBtn, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (typeof window.confirm === 'function') {
        if (!window.confirm(ctx.i18n.t('behavior.dim_screens.calibrate.confirm'))) return;
      }
      calibrateBtn.disabled = true;
      if (status) status.textContent = ctx.i18n.t('behavior.dim_screens.calibrate.running');
      try {
        const { browser: br } = await import('wxt/browser');
        const res = (await br.runtime.sendMessage({ type: 'vs:calibrate-screens' })) as
          | { ok?: boolean; screens?: number }
          | undefined;
        const found = typeof res?.screens === 'number' ? res.screens : 0;
        if (status) {
          status.textContent = ctx.i18n
            .t('behavior.dim_screens.calibrate.done')
            .replace('{n}', String(found));
        }
      } catch (e) {
        ctx.logger.warn('screen calibration failed', e);
        if (status) status.textContent = ctx.i18n.t('behavior.dim_screens.calibrate.failed');
      } finally {
        calibrateBtn.disabled = false;
      }
    });
  }

  // ----- Discovery / healthcheck (KillSwitch wiring -- Wave 1.9) -----
  const discoveryCb = menuRoot.querySelector<HTMLInputElement>('input[name="discovery-enabled"]');
  if (discoveryCb && deps.setDiscoveryEnabled) {
    ctx.cleanup.addEventListener(discoveryCb, 'change', () => {
      deps.setDiscoveryEnabled?.(discoveryCb.checked);
      ctx.ui.showNotification(
        ctx.i18n.t(discoveryCb.checked ? 'toast.discovery_on' : 'toast.discovery_off'),
        'info',
      );
    });
  }
  const healthCb = menuRoot.querySelector<HTMLInputElement>('input[name="healthcheck-enabled"]');
  if (healthCb && deps.setHealthCheckEnabled) {
    ctx.cleanup.addEventListener(healthCb, 'change', () => {
      deps.setHealthCheckEnabled?.(healthCb.checked);
      ctx.ui.showNotification(
        ctx.i18n.t(healthCb.checked ? 'toast.healthcheck_on' : 'toast.healthcheck_off'),
        'info',
      );
    });
  }

  // ----- Hotkey capture (focus on input -> next keydown becomes the new combo) -----
  for (const input of Array.from(menuRoot.querySelectorAll<HTMLInputElement>('.vs-hotkey-input'))) {
    const row = input.closest<HTMLElement>('.vs-hotkey-row');
    if (!row) continue;
    const action = asHotkeyAction(row.dataset.hotkeyType);
    const slotIndex = Number(row.dataset.slotIndex);
    if (!action || Number.isNaN(slotIndex)) continue;

    // Visual capture cue (audit B3.2): toggle .capturing on focus so
    // the CSS pulse animation (vs-capture-pulse keyframe) fires while
    // the input is listening. Mirror .user.js:4421-4427.
    // UX-006: while capturing, swap the value for a "Press keys…"
    // placeholder — focus alone read as "selected", not "listening".
    ctx.cleanup.addEventListener(input, 'focus', () => {
      input.classList.add('capturing');
      input.dataset.vsPrevValue = input.value;
      input.value = '';
      input.placeholder = ctx.i18n.t('hotkeys.listening');
    });
    ctx.cleanup.addEventListener(input, 'blur', () => {
      input.classList.remove('capturing');
      // No capture happened (Esc/Tab/click-away) — restore the old combo.
      if (input.value === '' && input.dataset.vsPrevValue) {
        input.value = input.dataset.vsPrevValue;
      }
      delete input.dataset.vsPrevValue;
      input.placeholder = ctx.i18n.t('hotkeys.placeholder');
    });

    // Audit 2026-05-09 sec C15: avoid concurrent hotkey writes — the
    // previous async handler awaited update() while the input was still
    // focused, allowing a second keypress to slice from the same stale
    // snapshot and clobber the first capture. dataset.busy short-circuits
    // re-entry; input is blurred synchronously.
    ctx.cleanup.addEventListener(input, 'keydown', (event) => {
      const ev = event as KeyboardEvent;
      if (ev.key === 'Escape' || ev.key === 'Tab') {
        input.blur();
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (input.dataset.vsBusy === '1') return;
      const hk = captureHotkey(ev);
      if (/^(Control|Shift|Alt|Meta)/.test(hk.key)) return;
      input.dataset.vsBusy = '1';
      input.value = formatHotkey(hk);
      input.classList.remove('capturing');
      input.blur();
      // UX-024: warn (don't block) when the combo collides with a
      // common browser/system shortcut — the binding still works, but
      // the user should know they're giving up native copy/paste etc.
      if (isBrowserReservedCombo(hk)) {
        ctx.ui.showNotification(
          ctx.i18n.t('toast.hotkey_reserved', { combo: formatHotkey(hk) }),
          'warn',
        );
      }
      const liveHotkeys = ctx.settingsStore.getKey('hotkeys');
      const arr = hotkeyArrayOf(liveHotkeys, action).slice();
      arr[slotIndex] = hk;
      ctx.settingsStore
        .update({ hotkeys: { ...liveHotkeys, [action]: arr } })
        .catch((e) => {
          ctx.logger.error('handlers: hotkey persist failed', e);
        })
        .finally(() => {
          delete input.dataset.vsBusy;
          // Audit 2026-05-09 perf P3: subscriber handles rerender.
        });
    });
  }

  // ----- Hotkey add / remove / reset -----
  for (const btn of Array.from(
    menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-hotkey-add]'),
  )) {
    ctx.cleanup.addEventListener(btn, 'click', async () => {
      const action = asHotkeyAction(btn.dataset.vsHotkeyAdd);
      if (!action) return;
      const live = ctx.settingsStore.getKey('hotkeys');
      const next = {
        ...live,
        [action]: [
          ...hotkeyArrayOf(live, action),
          // New empty slot — empty key string renders as a placeholder
          // input ("Кликните и нажмите клавиши..."), and never matches
          // a real keypress until the user fills it in. Auto-focus
          // below puts the input in capture-state immediately so the
          // user just presses keys.
          { ctrl: false, shift: false, alt: false, meta: false, key: '' } as Hotkey,
        ],
      };
      await ctx.settingsStore.update({ hotkeys: next });
      // Audit 2026-05-09 perf P3: subscriber handles rerender.
      // Auto-focus the newly added input so capture starts on first
      // keypress, no extra click required (audit C3.2). Mirror
      // .user.js:4485-4490 setTimeout(...newRow.click(), 50). We use
      // requestAnimationFrame to wait for the rerender to finish.
      requestAnimationFrame(() => {
        const inputs = menuRoot.querySelectorAll<HTMLInputElement>(
          `.vs-hotkey-row[data-hotkey-type="${action}"] .vs-hotkey-input`,
        );
        const last = inputs[inputs.length - 1];
        last?.focus();
      });
    });
  }

  for (const btn of Array.from(
    menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-hotkey-remove]'),
  )) {
    ctx.cleanup.addEventListener(btn, 'click', async () => {
      const row = btn.closest<HTMLElement>('.vs-hotkey-row');
      if (!row) return;
      const action = asHotkeyAction(row.dataset.hotkeyType);
      const slotIndex = Number(row.dataset.slotIndex);
      if (!action || Number.isNaN(slotIndex)) return;
      const live = ctx.settingsStore.getKey('hotkeys');
      const existing = hotkeyArrayOf(live, action);
      // The two core actions must keep at least one combo; the optional
      // quick-actions (reset/toggle/seek) may be emptied entirely.
      const isCore = action === 'speedUp' || action === 'speedDown';
      if (isCore && existing.length <= 1) {
        ctx.ui.showNotification(ctx.i18n.t('toast.shortcut_min'), 'warn');
        return;
      }
      const arr = existing.slice();
      arr.splice(slotIndex, 1);
      await ctx.settingsStore.update({ hotkeys: { ...live, [action]: arr } });
      // Audit 2026-05-09 perf P3: subscriber handles rerender.
    });
  }

  for (const btn of Array.from(
    menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-hotkey-reset]'),
  )) {
    ctx.cleanup.addEventListener(btn, 'click', async () => {
      const action = asHotkeyAction(btn.dataset.vsHotkeyReset);
      if (!action) return;
      const fresh = defaultSettings(ctx.settingsStore.getKey('language')).hotkeys;
      const live = ctx.settingsStore.getKey('hotkeys');
      const freshArr = hotkeyArrayOf(fresh, action);
      // UX-025: confirm only when discarding actual customisation.
      const differs = JSON.stringify(hotkeyArrayOf(live, action)) !== JSON.stringify(freshArr);
      if (differs && typeof window.confirm === 'function') {
        if (!window.confirm(ctx.i18n.t('confirm.reset_partial'))) return;
      }
      await ctx.settingsStore.update({
        hotkeys: { ...live, [action]: [...freshArr] },
      });
      // Audit 2026-05-09 perf P3: subscriber handles rerender.
    });
  }

  // ----- FEAT-022: one-click preset profiles -----
  const PRESET_PROFILES: Record<string, number[]> = {
    movies: [1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.75, 2],
    lectures: [1, 1.5, 2, 2.5, 3],
    minimal: [1, 1.5, 2],
  };
  for (const btn of Array.from(
    menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-preset-profile]'),
  )) {
    ctx.cleanup.addEventListener(btn, 'click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const profile = PRESET_PROFILES[btn.dataset.vsPresetProfile ?? ''];
      if (!profile) return;
      const current = ctx.settingsStore.getKey('speedPresets') ?? [];
      const differs = JSON.stringify([...current].sort()) !== JSON.stringify([...profile].sort());
      if (!differs) return;
      // Replacing a hand-customised list is destructive — confirm first.
      if (typeof window.confirm === 'function') {
        if (!window.confirm(ctx.i18n.t('confirm.reset_partial'))) return;
      }
      await ctx.settingsStore.update({ speedPresets: [...profile] });
    });
  }

  // ----- FEAT-017: volume boost -----
  const boostInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-volume-boost]');
  if (boostInput) {
    ctx.cleanup.addEventListener(boostInput, 'change', async () => {
      const parsed = parseFloat(boostInput.value.replace(',', '.'));
      if (!Number.isFinite(parsed) || parsed < 100 || parsed > 300) {
        flagInvalid(boostInput, true);
        ctx.ui.showNotification(ctx.i18n.t('toast.preset_invalid'), 'error');
        return;
      }
      flagInvalid(boostInput, false);
      const gain = clampBoost(parsed / 100);
      await ctx.settingsStore.update({ volumeBoost: gain });
      // Apply immediately to the live video (the change-event IS the
      // user gesture Web Audio needs to start).
      const v = ctx.discovery.resolve('video');
      if (v instanceof HTMLVideoElement) {
        const ok = applyVolumeBoost(v, gain, ctx.logger);
        if (!ok) {
          ctx.ui.showNotification(ctx.i18n.t('toast.volume_boost_failed'), 'warn');
        }
      }
    });
    ctx.cleanup.addEventListener(boostInput, 'input', () => {
      flagInvalid(boostInput, false);
    });
  }

  // ----- FEAT-018: hotkey speed step -----
  const stepInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-speed-step]');
  if (stepInput) {
    ctx.cleanup.addEventListener(stepInput, 'change', async () => {
      const parsed = parseFloat(stepInput.value.replace(',', '.'));
      if (!Number.isFinite(parsed) || parsed < 0.01 || parsed > 1) {
        flagInvalid(stepInput, true);
        ctx.ui.showNotification(ctx.i18n.t('toast.preset_invalid'), 'error');
        return;
      }
      flagInvalid(stepInput, false);
      await ctx.settingsStore.update({ speedStep: Math.round(parsed * 100) / 100 });
    });
    ctx.cleanup.addEventListener(stepInput, 'input', () => {
      flagInvalid(stepInput, false);
    });
  }

  // ----- FEAT-014: seek step (seconds) -----
  const seekInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-seek-seconds]');
  if (seekInput) {
    ctx.cleanup.addEventListener(seekInput, 'change', async () => {
      const parsed = parseFloat(seekInput.value.replace(',', '.'));
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 120) {
        flagInvalid(seekInput, true);
        ctx.ui.showNotification(ctx.i18n.t('toast.preset_invalid'), 'error');
        return;
      }
      flagInvalid(seekInput, false);
      await ctx.settingsStore.update({ seekSeconds: Math.round(parsed) });
    });
    ctx.cleanup.addEventListener(seekInput, 'input', () => {
      flagInvalid(seekInput, false);
    });
  }

  // ----- Diagnostics actions -----
  for (const btn of Array.from(menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-diag]'))) {
    ctx.cleanup.addEventListener(btn, 'click', () => {
      const action = btn.dataset.vsDiag;
      if (action === 'feedback') {
        openFeedbackPage(btn.dataset.vsFeedbackAttach === '1');
        return;
      }
      if (
        action === 'recheck' ||
        action === 'copy' ||
        action === 'purge-cache' ||
        action === 'full-reset'
      ) {
        deps.onDiag(action);
      }
    });
  }

  // ----- Export / Import -----
  const mirrorsForXfer = deps.mirrors;
  const exportBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-action="export"]');
  if (exportBtn) {
    ctx.cleanup.addEventListener(exportBtn, 'click', () => {
      exportSettingsToFile(ctx, mirrorsForXfer?.list());
    });
  }
  const importBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-action="import"]');
  if (importBtn) {
    ctx.cleanup.addEventListener(importBtn, 'click', () => {
      openImportPicker(
        ctx,
        (result) => {
          if (result.ok) {
            ctx.ui.showNotification(ctx.i18n.t('settings.import.success'), 'info');
            // Audit 2026-05-09 perf P3: subscriber handles rerender.
          } else if (result.cancelled) {
            // UX-032: user declined the preview — not an error.
            ctx.ui.showNotification(ctx.i18n.t('toast.import_cancelled'), 'info');
          } else {
            ctx.ui.showNotification(
              ctx.i18n.t('settings.import.failure', { message: result.message ?? 'unknown' }),
              'error',
            );
          }
        },
        mirrorsForXfer ? (hosts) => mirrorsForXfer.replaceAll(hosts) : undefined,
      );
    });
  }

  // ----- User mirrors (Mirrors tab) -----
  attachMirrorHandlers(menuRoot, ctx, deps);
}

/** Toast key per rejection reason; 'empty' stays silent (mirrors the
 *  preset-input convention: empty submit is a no-op). */
const MIRROR_TOAST_KEY: Record<MirrorRejectReason, string> = {
  empty: '',
  scheme: 'toast.mirror_invalid',
  invalid: 'toast.mirror_invalid',
  ip: 'toast.mirror_ip',
  no_dot: 'toast.mirror_no_dot',
  builtin: 'toast.mirror_builtin',
  duplicate: 'toast.mirror_duplicate',
  limit: 'toast.mirror_limit',
};

function attachMirrorHandlers(
  menuRoot: Element,
  ctx: AppContext,
  deps: SettingsHandlersDeps,
): void {
  const mirrors = deps.mirrors;
  if (!mirrors) return;

  const mirrorInput = menuRoot.querySelector<HTMLInputElement>('[data-vs-mirror-input]');

  async function submitMirror(raw: string): Promise<void> {
    if (!mirrors || !raw.trim()) return;
    const res = await mirrors.add(raw);
    if (!res.ok) {
      // UX-026: hard input errors get the inline red ring; soft cases
      // (already on the list / built-in) are informational, not typos.
      const soft = res.reason === 'duplicate' || res.reason === 'builtin';
      flagInvalid(mirrorInput, !soft);
      const key = MIRROR_TOAST_KEY[res.reason];
      if (key) {
        ctx.ui.showNotification(
          ctx.i18n.t(key, { max: MAX_USER_MIRRORS }),
          soft ? 'warn' : 'error',
        );
      }
      return;
    }
    flagInvalid(mirrorInput, false);
    if (mirrorInput) mirrorInput.value = '';
    ctx.ui.showNotification(ctx.i18n.t('toast.mirror_added', { host: res.host }), 'success');
    deps.rerender();
  }

  const addBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-mirror-add]');
  if (addBtn && mirrorInput) {
    ctx.cleanup.addEventListener(addBtn, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      // No awaits before mirrors.add — the popup impl calls
      // permissions.request inside and needs the click's user gesture.
      void submitMirror(mirrorInput.value);
    });
    ctx.cleanup.addEventListener(mirrorInput, 'keydown', (event) => {
      const ev = event as KeyboardEvent;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        void submitMirror(mirrorInput.value);
      }
    });
    ctx.cleanup.addEventListener(mirrorInput, 'input', () => {
      flagInvalid(mirrorInput, false);
    });
  }

  const addCurrentBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-mirror-add-current]');
  if (addCurrentBtn) {
    ctx.cleanup.addEventListener(addCurrentBtn, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const host = addCurrentBtn.dataset.vsMirrorAddCurrent;
      if (host) void submitMirror(host);
    });
  }

  for (const btn of Array.from(
    menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-mirror-remove]'),
  )) {
    ctx.cleanup.addEventListener(btn, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const host = btn.dataset.vsMirrorRemove;
      if (!host) return;
      void mirrors.remove(host).then(() => {
        ctx.ui.showNotification(ctx.i18n.t('toast.mirror_removed'), 'info');
        deps.rerender();
      });
    });
  }

  for (const btn of Array.from(
    menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-mirror-grant]'),
  )) {
    ctx.cleanup.addEventListener(btn, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const host = btn.dataset.vsMirrorGrant;
      if (!host || !mirrors.grant) return;
      // Synchronous call into permissions.request — user gesture.
      void mirrors.grant(host).then((granted) => {
        ctx.ui.showNotification(
          ctx.i18n.t(granted ? 'toast.mirror_granted' : 'toast.mirror_grant_denied'),
          granted ? 'success' : 'warn',
        );
        deps.rerender();
      });
    });
  }

  const reloadBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-mirror-reload]');
  if (reloadBtn) {
    ctx.cleanup.addEventListener(reloadBtn, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      mirrors.reloadCurrentTab?.();
    });
  }

  // "Open HDRezka" — jump to a working mirror when no rezka tab is open.
  const openBtn = menuRoot.querySelector<HTMLButtonElement>('[data-vs-mirror-open]');
  const openMirror = mirrors.openMirror;
  if (openBtn && openMirror) {
    ctx.cleanup.addEventListener(openBtn, 'click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openMirror();
    });
  }

  // Built-in chips — click a specific mirror (with its live status dot) to
  // open it directly. Popup-only; the in-player surface renders static chips.
  const openHost = mirrors.openHost;
  if (openHost) {
    for (const chip of Array.from(
      menuRoot.querySelectorAll<HTMLButtonElement>('[data-vs-mirror-open-host]'),
    )) {
      const host = chip.dataset.vsMirrorOpenHost;
      if (!host) continue;
      ctx.cleanup.addEventListener(chip, 'click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openHost(host);
      });
    }
  }

  // Auto-follow opt-in toggle. setAutoFollow requests the all-sites grant,
  // so it must run synchronously from the change event (user gesture) with
  // no await before it. It returns the FINAL state (false on denial), which
  // we reflect back onto the checkbox so the UI never lies.
  const autoFollowCb = menuRoot.querySelector<HTMLInputElement>('input[name="autofollow-mirrors"]');
  const setAutoFollow = mirrors.setAutoFollow;
  if (autoFollowCb && setAutoFollow) {
    ctx.cleanup.addEventListener(autoFollowCb, 'change', () => {
      const want = autoFollowCb.checked;
      void setAutoFollow(want).then((applied) => {
        autoFollowCb.checked = applied;
        if (want && !applied) {
          ctx.ui.showNotification(ctx.i18n.t('toast.autofollow_denied'), 'warn');
        } else {
          ctx.ui.showNotification(
            ctx.i18n.t(applied ? 'toast.autofollow_on' : 'toast.autofollow_off'),
            'info',
          );
        }
        deps.rerender();
      });
    });
  }
}

function attachToggle(
  menuRoot: Element,
  ctx: AppContext,
  inputName: string,
  settingKey:
    | 'rememberSpeed'
    | 'compactMode'
    | 'preservePitch'
    | 'rememberPerVideo'
    | 'showTimeSaved'
    | 'dimOtherScreens',
  onChanged?: () => void,
): void {
  const cb = menuRoot.querySelector<HTMLInputElement>(`input[name="${inputName}"]`);
  if (!cb) return;
  ctx.cleanup.addEventListener(cb, 'change', async () => {
    await ctx.settingsStore.update({ [settingKey]: cb.checked } as never);
    onChanged?.();
  });
}
