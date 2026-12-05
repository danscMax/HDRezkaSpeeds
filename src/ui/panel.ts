/**
 * Builds the in-player panel: speed buttons row + slider + gear (settings)
 * button + (lazy-mounted) settings modal. Returns a control surface the
 * UiPort impl wraps to fulfil the Wave 1.7 controller's calls.
 *
 * The panel is created BEFORE the AppContext is fully assembled (to avoid
 * the chicken-and-egg between AppContext.ui and UiPort impl construction).
 * Therefore we receive the bits we need (settings/speed stores, cleanup,
 * i18n, discovery, the click router from the speed controller) directly,
 * and the orchestrator (Wave 1.10) wires the UiPort hook afterwards.
 */

import { CleanupRegistry } from '../app/cleanup';
import type { AppContext } from '../app/context';
import { defaultPresetsFor, speedBoundsFor, supportsContentMemory } from '../config';
import {
  applyTransient,
  handleSpeedButtonClick,
  setGlobal,
  setTemporary,
  toggleContentMemory,
} from '../speed/controller';
import type { AddMirrorResult } from '../storage/mirrors-store';
import { refreshActiveButton, refreshPinnedButton, renderButtonsRow } from './buttons';
import { vsFilledGearIcon, vsIcon } from './icons';
import { disposeNotificationStack } from './notifications';
import { disposeSpeedPopup } from './popup';
import { refreshDiagnosticStatus } from './settings/diag-status';
import { attachSettingsHandlers, captureSettingsFocus } from './settings/handlers';
import { type ActiveTab, type MirrorsViewModel, renderSettingsMenu } from './settings/modal';
import { renderSlider, setSliderRange, setSliderValue, updateSliderFill } from './slider';

/** Diag-action sink. The orchestrator passes a real implementation that
 *  can purge cache, copy report, or trip the KillSwitch. */
export interface DiagActions {
  recheck(): void;
  copyReport(): Promise<boolean>;
  purgeCache(): Promise<void>;
  fullReset(): Promise<void>;
}

/** KillSwitch read/write, surfaced through the panel so the settings
 *  modal can bind discovery/healthcheck toggles. */
export interface KillSwitchControl {
  isDiscoveryEnabled(): boolean;
  isHealthCheckEnabled(): boolean;
  setDiscoveryEnabled(on: boolean): Promise<void>;
  setHealthCheckEnabled(on: boolean): Promise<void>;
}

export interface PanelHandle {
  /** The root DOM node to insert into the player. */
  element: HTMLElement;
  /** Call after the speed changes (sync; no DOM thrash). */
  refreshButtons: (speed: number) => void;
  refreshSlider: (speed: number) => void;
  /** Re-render the settings modal contents (after a setting change). */
  rerenderSettings: () => void;
  /** Apply layout changes (slider position toggled). */
  applyLayout: () => void;
  /** Toggle the red warning dot on the gear icon. Wired by the
   *  orchestrator's HealthChecker subscription so the user sees a
   *  visual cue that diagnostics found a problem (audit A3.1). */
  setGearWarning: (on: boolean) => void;
  dispose: () => void;
}

/** User-mirrors surface for the in-player Mirrors tab. The orchestrator
 *  owns the storage-backed snapshot; the panel renders synchronously
 *  from `getViewModel()` and kicks `refresh()` on gear open. */
export interface PanelMirrors {
  /** Sync snapshot for the current render. */
  getViewModel(): MirrorsViewModel;
  /** Re-read the store + permission status. Resolves true on change. */
  refresh(): Promise<boolean>;
  add(rawInput: string): Promise<AddMirrorResult>;
  remove(host: string): Promise<void>;
  /** Replace the whole list (settings import; raw = untrusted JSON). */
  replaceAll(hosts: unknown): Promise<void>;
}

export interface CreatePanelOptions {
  ctx: AppContext;
  scriptVersion: string;
  /** Custom preset list per site; falls back to DEFAULT_PRESETS. */
  presets?: readonly number[];
  /** Real KillSwitch handle. Populated by the orchestrator (Wave 1.10);
   *  the popup builds a stub that returns true/no-ops. */
  killSwitch?: KillSwitchControl;
  /** Diagnostic action sink. Defaults to no-ops when not provided. */
  diagActions?: DiagActions;
  /** User-mirrors wiring. Absent in the userscript build — the Mirrors
   *  tab is hidden there (TM @match governs where the script runs). */
  mirrors?: PanelMirrors;
}

export function createPanel(opts: CreatePanelOptions): PanelHandle {
  const { ctx, scriptVersion } = opts;
  const bounds = speedBoundsFor(ctx.site);
  const killSwitch = opts.killSwitch;
  const diagActions = opts.diagActions;
  const mirrorsOpt = opts.mirrors;

  /**
   * Resolve the current preset list. User can customise via Settings →
   * General → "Speed buttons", which writes to `Settings.speedPresets`.
   * Falls back to the per-site default if the explicit `opts.presets`
   * override is absent AND the user's settings list is empty (which can
   * happen after a botched import or a "remove all" click).
   */
  const resolvePresets = (): readonly number[] => {
    if (opts.presets && opts.presets.length > 0) return opts.presets;
    const stored = ctx.settingsStore.getKey('speedPresets');
    if (Array.isArray(stored) && stored.length > 0) return stored;
    return defaultPresetsFor(ctx.site);
  };

  const root = document.createElement('div');
  root.className = 'vs-panel';
  root.dataset.vsSite = ctx.site;

  // Pinned = the saved/default speed when rememberSpeed is on. Used
  // to decorate that button with a small dot so the user sees which
  // speed will be applied to fresh videos.
  const computePinnedSpeed = (): number | null => {
    return ctx.settingsStore.getKey('rememberSpeed') === true ? ctx.speedStore.current() : null;
  };

  const buttonsRow = renderButtonsRow({
    speeds: resolvePresets(),
    current: ctx.speedStore.current(),
    pinned: computePinnedSpeed(),
    buttonTitle: ctx.i18n.t('panel.button.tooltip'),
  });
  /**
   * Resolve the user's slider range. Falls back to site bounds when the
   * user hasn't set a custom value or the stored value is incoherent
   * relative to the site (e.g. a TM-imported sliderMin that's below
   * what the site supports).
   */
  const resolveSliderRange = (): { min: number; max: number } => {
    const storedMin = ctx.settingsStore.getKey('sliderMin');
    const storedMax = ctx.settingsStore.getKey('sliderMax');
    const min =
      typeof storedMin === 'number' && storedMin >= bounds.min && storedMin < bounds.max
        ? storedMin
        : bounds.min;
    // Default upper bound follows the fastest preset button (clamped to the
    // site cap, kept strictly above min) so the slider spans exactly the
    // buttons. Was bounds.max (10x), which read as absurdly high next to the
    // ~2x buttons. An explicit user-set sliderMax still wins.
    //
    // Derive presetMax from resolvePresets() — the SAME source the buttons
    // render from — not the raw `speedPresets` key. When nothing is stored
    // (fresh profile), the buttons fall back to defaultPresetsFor(site) while
    // the raw key is empty; reading the key directly then fell through to
    // bounds.max (10x), so the slider spanned to 10 even though the fastest
    // button was 2x. (Bug in the original 0.6.0 slider-default-fastest change.)
    const presets = resolvePresets();
    const presetMax = presets.length > 0 ? Math.max(...presets) : bounds.max;
    const defaultMax = Math.min(bounds.max, Math.max(presetMax, min + 0.1));
    const max =
      typeof storedMax === 'number' && storedMax > min && storedMax <= bounds.max
        ? storedMax
        : defaultMax;
    return { min, max };
  };
  const initialRange = resolveSliderRange();
  const sliderContainer = renderSlider({
    current: ctx.speedStore.current(),
    min: initialRange.min,
    max: initialRange.max,
  });

  const gearWrapper = document.createElement('div');
  gearWrapper.className = 'vs-gear-wrapper';
  const gearBtn = document.createElement('button');
  gearBtn.type = 'button';
  gearBtn.className = 'vs-gear-button';
  // aria-label for screen readers; title gives the same affordance to
  // sighted hover users.
  gearBtn.setAttribute('aria-label', ctx.i18n.t('menu.title'));
  // Audit 2026-05-09 a11y Q1: dialog with form inputs, not menu.
  gearBtn.setAttribute('aria-haspopup', 'dialog');
  gearBtn.setAttribute('aria-expanded', 'false');
  gearBtn.title = ctx.i18n.t('menu.title');
  gearBtn.appendChild(vsFilledGearIcon(16));

  const settingsMenu = document.createElement('div');
  settingsMenu.className = 'settings-menu';
  settingsMenu.setAttribute('role', 'dialog');
  settingsMenu.setAttribute('aria-modal', 'false');
  settingsMenu.setAttribute('aria-label', ctx.i18n.t('menu.title'));
  settingsMenu.setAttribute('aria-hidden', 'true');

  gearWrapper.appendChild(gearBtn);
  gearWrapper.appendChild(settingsMenu);

  // Audit 2026-05-10: explicit "save as default" pin button. Click =
  // setGlobal(currentSpeed). Discoverable alternative to the
  // double-click-on-preset shortcut for power users.
  const pinBtn = document.createElement('button');
  pinBtn.type = 'button';
  pinBtn.className = 'vs-pin-button';
  pinBtn.setAttribute('aria-label', ctx.i18n.t('panel.pin.aria'));
  pinBtn.title = ctx.i18n.t('panel.pin.tooltip');
  pinBtn.appendChild(vsIcon('bookmark', 14));
  ctx.cleanup.addEventListener(pinBtn, 'click', () => {
    // Audit 2026-05-11 (post-0.4.0): pin must save the EFFECTIVE
    // playing speed, not the persisted global. Mirror of VS fix —
    // read order: video.playbackRate → smart() → current().
    const video = ctx.discovery.resolve('video');
    const vRate =
      video instanceof HTMLVideoElement && Number.isFinite(video.playbackRate)
        ? video.playbackRate
        : null;
    const speed = vRate ?? ctx.speedStore.smart() ?? ctx.speedStore.current();
    if (Number.isFinite(speed)) {
      void setGlobal(ctx, speed);
    }
  });

  // UX-034: pin the speed for THIS channel (YouTube) / title (HDRezka).
  // The neighbouring bookmark button saves a default for everything; this
  // one saves it for the content you are watching, and lights up while
  // that content has its own speed. Two visible buttons instead of one
  // overloaded gesture: a single click on a preset is now purely
  // "this video", which is what a viewer slowing down one clip expects.
  // Not rendered on sites with no stable content key.
  const channelBtn = document.createElement('button');
  channelBtn.type = 'button';
  channelBtn.className = 'vs-pin-button vs-channel-button';
  channelBtn.appendChild(vsIcon('tv', 14));
  channelBtn.style.display = supportsContentMemory(ctx.site) ? '' : 'none';
  const refreshChannelButton = (): void => {
    if (!supportsContentMemory(ctx.site)) return;
    const saved = ctx.speedStore.activeMemory();
    const known = ctx.speedStore.activeMemoryKey() !== null;
    const on = saved !== null;
    channelBtn.classList.toggle('is-active', on);
    channelBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    channelBtn.disabled = !known;
    channelBtn.setAttribute(
      'aria-label',
      on ? ctx.i18n.t('panel.channel.aria_on') : ctx.i18n.t('panel.channel.aria_off'),
    );
    channelBtn.title = !known
      ? ctx.i18n.t('panel.channel.tooltip_unknown')
      : on
        ? ctx.i18n.t('panel.channel.tooltip_on', { speed: saved })
        : ctx.i18n.t('panel.channel.tooltip_off');
  };
  refreshChannelButton();
  ctx.cleanup.addEventListener(channelBtn, 'click', () => {
    void toggleContentMemory(ctx).then(refreshChannelButton);
  });

  // FEAT-016: "finish N min earlier" badge. Lives INSIDE the buttons row
  // so the bottom-layout grid areas stay untouched; re-appended after
  // every presets rebuild (replaceChildren wipes it).
  const timeSaved = document.createElement('span');
  timeSaved.className = 'vs-time-saved';
  timeSaved.style.display = 'none';
  const updateTimeSaved = (speed: number): void => {
    // Hidden by user preference (FEAT-016 toggle) — default on.
    if (ctx.settingsStore.getKey('showTimeSaved') === false) {
      timeSaved.style.display = 'none';
      return;
    }
    const v = ctx.discovery.resolve('video') as HTMLVideoElement | null;
    const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    if (!dur || !(speed > 1.02)) {
      timeSaved.style.display = 'none';
      return;
    }
    const savedSec = dur * (1 - 1 / speed);
    const value =
      savedSec >= 60
        ? `${Math.round(savedSec / 60)}${ctx.i18n.t('time.min_suffix')}`
        : `${Math.round(savedSec)}${ctx.i18n.t('time.sec_suffix')}`;
    // Clock icon + value: the icon signals the badge is about time saved, so
    // "−11 min" isn't cryptic without hovering to read the tooltip.
    timeSaved.replaceChildren(vsIcon('clock', 11), document.createTextNode(`−${value}`));
    timeSaved.title = ctx.i18n.t('panel.time_saved.tip', { value });
    timeSaved.style.display = '';
  };
  buttonsRow.appendChild(timeSaved);

  root.appendChild(buttonsRow);
  root.appendChild(sliderContainer);
  root.appendChild(pinBtn);
  root.appendChild(channelBtn);
  root.appendChild(gearWrapper);

  // ----- Tab state preserved across rerenders -----
  let activeTab: ActiveTab = 'general';

  // ----- Click handlers on speed buttons -----
  ctx.cleanup.addEventListener(buttonsRow, 'click', (event) => {
    const target = event.target as HTMLElement | null;
    const btn = target?.closest<HTMLButtonElement>('.speed-button');
    if (!btn) return;
    const speed = parseFloat(btn.dataset.vsSpeed ?? '');
    if (Number.isFinite(speed)) {
      handleSpeedButtonClick(ctx, speed);
    }
  });

  // ----- Slider input -----
  // Drag goes through plain setSpeed(), NOT through handleSpeedButtonClick.
  // The click router has a 400ms debounce counter that increments on every
  // tick; routing slider 'input' events through it counted each pixel of
  // drag as another click and after 2 ticks force-promoted the drag to
  // setGlobal (toast + force-enabled rememberSpeed) -- regression flagged
  // by Wave A audit. Original userscript at .user.js:4817-4821 also
  // sidesteps the click semantics for slider drag.
  const sliderInput = sliderContainer.querySelector<HTMLInputElement>('.speed-slider');
  if (sliderInput) {
    // Drag is rAF-coalesced applyTransient (no storage write per pixel),
    // and persistence happens once on `change` (release). Audit
    // 2026-05-11 W5.8 (PLAT-007): the real benefit is amortizing the
    // IPC round-trip to the service worker + disk-IO across the drag
    // burst; chrome.storage.local has no rate-limit quota (that was
    // a doc error in the previous comment — only chrome.storage.sync
    // is rate-limited).
    let pendingRaf: number | null = null;
    let pendingSpeed: number | null = null;
    ctx.cleanup.addEventListener(sliderInput, 'input', () => {
      const value = parseFloat(sliderInput.value);
      if (!Number.isFinite(value)) return;
      pendingSpeed = value;
      if (pendingRaf !== null) return;
      pendingRaf = requestAnimationFrame(() => {
        pendingRaf = null;
        if (pendingSpeed !== null) {
          // Audit 2026-05-11 W5.5 (PERF-005): updateSliderFill moved
          // into the rAF callback. Same buttery feedback at half
          // the DOM ops/sec on high-DPI mice / touchpads.
          updateSliderFill(sliderInput);
          applyTransient(ctx, pendingSpeed);
          pendingSpeed = null;
        }
      });
    });
    ctx.cleanup.addEventListener(sliderInput, 'change', () => {
      if (pendingRaf !== null) {
        cancelAnimationFrame(pendingRaf);
        pendingRaf = null;
      }
      pendingSpeed = null;
      const value = parseFloat(sliderInput.value);
      if (Number.isFinite(value)) {
        // Audit 2026-05-10: slider release applies as TEMPORARY (one-shot)
        // — same as a single button click. Persistent default is set
        // explicitly via the pin button or double-click on a preset.
        void setTemporary(ctx, value);
      }
    });
    // Mobile: stop the page from scrolling while the user drags the slider
    // thumb. Mirrors .user.js:4824-4829 — without this, dragging on a
    // touch device scrolls the viewport instead of moving the thumb.
    // `passive: false` is required for preventDefault on touch events.
    ctx.cleanup.addEventListener(
      sliderInput,
      'touchmove',
      (e) => {
        e.preventDefault();
      },
      { passive: false },
    );
  }

  // ----- Menu-scoped cleanup registry. Disposed + replaced on every
  //       rerender so attachSettingsHandlers' ~25 listeners-per-render
  //       don't accumulate on the panel's main registry forever (would
  //       leak DOM-node refs to detached settings-menu children).
  let menuRegistry: CleanupRegistry | null = null;
  ctx.cleanup.add(() => {
    if (menuRegistry) {
      try {
        menuRegistry.dispose();
      } catch {
        /* swallow */
      }
      menuRegistry = null;
    }
  });

  // ----- Gear toggle -----
  //
  // After making the menu visible we measure its bounding box and flip
  // its anchor to the LEFT if the default right-anchored position
  // pushes it off the viewport (audit: user reported the menu vanishing
  // off the screen on narrow layouts where the gear sits near the
  // viewport's left edge -- happens in `bottom` layout when the panel
  // wraps and the gear lands on the second row).
  function isMenuOpen(): boolean {
    return settingsMenu.classList.contains('show');
  }

  // Vertical flip decision is FROZEN at menu-open time. Without this,
  // every tab switch (rerender) recomputed flip-y based on the current
  // tab's content height — and tabs of different heights would put the
  // menu above-gear on one tab and below-gear on the next. User
  // perceived this as the menu jumping around (audit 2026-04-28). The
  // first call to adjustMenuPosition after open decides; later calls
  // (tab switches, settings change) only refresh horizontal placement
  // and max-height. Reset to null when the menu closes.
  let frozenFlipY: 'up' | 'down' | null = null;

  function adjustMenuPosition(): void {
    if (!isMenuOpen()) return;

    // Audit 2026-05-10 root-cause: clear inline overrides BEFORE
    // measuring. settingsMenu.scrollHeight reflects the current
    // (clamped) layout, so reading it without first clearing
    // max-height would return the previous-call's clamp value, not
    // the natural content height. That made `naturalH > room`
    // misfire and the menu would alternate between clamped and
    // unclamped on each call — visually it lost its top portion
    // (header + tabs scrolled past the viewport top) and then
    // "self-recovered" on the next pass.
    settingsMenu.removeAttribute('data-vs-flip');
    settingsMenu.removeAttribute('data-vs-flip-y');
    settingsMenu.style.removeProperty('max-height');
    settingsMenu.style.removeProperty('left');
    settingsMenu.style.removeProperty('right');

    const PAD = 8;
    const wrapperRect = gearWrapper.getBoundingClientRect();
    const gearRect = gearBtn.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const menuRect = settingsMenu.getBoundingClientRect();
    const menuW = settingsMenu.offsetWidth || menuRect.width;
    const naturalH = settingsMenu.scrollHeight;
    const spaceBelow = Math.max(0, viewportH - gearRect.bottom - PAD);
    const spaceAbove = Math.max(0, gearRect.top - PAD);

    let absLeft = wrapperRect.right - menuW;
    if (absLeft < PAD) {
      const leftAnchored = wrapperRect.left;
      if (leftAnchored + menuW <= viewportW - PAD) {
        absLeft = leftAnchored;
      } else {
        absLeft = Math.max(PAD, viewportW - menuW - PAD);
      }
    }
    if (frozenFlipY === null) {
      if (menuRect.bottom > viewportH - 4 && spaceAbove > spaceBelow) {
        frozenFlipY = 'up';
      } else {
        frozenFlipY = 'down';
      }
    }
    const room = frozenFlipY === 'up' ? spaceAbove : spaceBelow;
    const needsMaxHeight = naturalH > room && room > 0;

    settingsMenu.style.left = `${absLeft - wrapperRect.left}px`;
    settingsMenu.style.right = 'auto';
    if (frozenFlipY === 'up') {
      settingsMenu.setAttribute('data-vs-flip-y', 'up');
    }
    if (needsMaxHeight) {
      settingsMenu.style.maxHeight = `${room}px`;
    }
  }

  function closeMenu(): void {
    settingsMenu.classList.remove('show');
    settingsMenu.setAttribute('aria-hidden', 'true');
    gearBtn.setAttribute('aria-expanded', 'false');
    // Reset the frozen flip so the next open re-decides based on the
    // current viewport (the user may have scrolled or resized).
    frozenFlipY = null;
  }

  ctx.cleanup.addEventListener(gearBtn, 'click', (event) => {
    event.stopPropagation();
    if (isMenuOpen()) {
      closeMenu();
    } else {
      rerenderSettings();
      settingsMenu.classList.add('show');
      settingsMenu.setAttribute('aria-hidden', 'false');
      gearBtn.setAttribute('aria-expanded', 'true');
      adjustMenuPosition();
      // Refresh the user-mirrors snapshot (storage list + permission
      // status from the background) and repaint if it changed while the
      // menu was closed. First paint uses the cached snapshot, so the
      // menu never blocks on the round-trip.
      if (mirrorsOpt) {
        void mirrorsOpt.refresh().then((changed) => {
          if (changed && isMenuOpen()) rerenderSettings();
        });
      }
    }
  });

  // Stop clicks INSIDE the menu from bubbling to YouTube's body-level
  // click delegation (Polymer/React event delegate would otherwise
  // re-interpret tab/toggle clicks as host-page actions). Ported from
  // .user.js:4758. Also keeps the document-close handler below from
  // firing on intra-menu clicks.
  ctx.cleanup.addEventListener(settingsMenu, 'click', (event) => {
    event.stopPropagation();
  });

  // Audit 2026-05-09 MAJOR-UI: Escape closes the menu (a11y / standard
  // dialog convention). UX-030: Tab is trapped inside the open dialog —
  // without the trap, keyboard focus silently wandered into the host
  // page behind the menu and the user lost track of it.
  ctx.cleanup.addEventListener(
    document,
    'keydown',
    (event) => {
      if (!isMenuOpen()) return;
      const ev = event as KeyboardEvent;
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        ev.preventDefault();
        closeMenu();
        gearBtn.focus();
        return;
      }
      if (ev.key === 'Tab') {
        const focusables = Array.from(
          settingsMenu.querySelectorAll<HTMLElement>(
            'button, [href], input:not([type="hidden"]), select, textarea, [tabindex]',
          ),
        ).filter(
          (el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length,
        );
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        // Focus outside the dialog (e.g. still on the gear) — pull it in.
        if (!(active instanceof HTMLElement) || !settingsMenu.contains(active)) {
          ev.preventDefault();
          first.focus();
          return;
        }
        if (ev.shiftKey && active === first) {
          ev.preventDefault();
          last.focus();
        } else if (!ev.shiftKey && active === last) {
          ev.preventDefault();
          first.focus();
        }
      }
    },
    { capture: true },
  );

  // Click outside the gear-wrapper closes the menu.
  ctx.cleanup.addEventListener(document, 'click', (event) => {
    if (!isMenuOpen()) return;
    const target = event.target as Node | null;
    if (target && !gearWrapper.contains(target)) {
      closeMenu();
    }
  });

  // ----- Settings re-renderer -----
  function rerenderSettings(): HTMLElement {
    const restoreFocus = captureSettingsFocus(settingsMenu);
    // Dispose the previous menu's listeners first. Bounds the listener
    // count to the current render's needs.
    if (menuRegistry) menuRegistry.dispose();
    menuRegistry = new CleanupRegistry();
    const menuCtx: AppContext = { ...ctx, cleanup: menuRegistry };

    // Every settings write re-renders the whole dialog, and replaceChildren
    // drops the scroll position with it — so flipping a toggle halfway down
    // the list threw the user back to the top. Remember where they were and
    // put them back after the swap.
    const scrollTop = settingsMenu.querySelector('.vs-menu-body')?.scrollTop ?? 0;

    settingsMenu.replaceChildren(
      renderSettingsMenu({
        settings: ctx.settingsStore.get(),
        site: ctx.site,
        i18n: ctx.i18n,
        activeTab,
        scriptVersion,
        // Read each flag from its OWN getter. The previous code used
        // killSwitchEngaged() (= !healthCheckEnabled) for the discovery
        // toggle, so the discovery checkbox always mirrored the
        // healthcheck state -- regression M8.
        discoveryEnabled: killSwitch ? killSwitch.isDiscoveryEnabled() : true,
        healthCheckEnabled: killSwitch ? killSwitch.isHealthCheckEnabled() : true,
        mirrors: mirrorsOpt?.getViewModel(),
      }),
    );

    if (scrollTop > 0) {
      const body = settingsMenu.querySelector('.vs-menu-body');
      if (body) body.scrollTop = scrollTop;
    }

    restoreFocus(settingsMenu);
    attachSettingsHandlers(settingsMenu, menuCtx, {
      setActiveTab: (t) => {
        activeTab = t;
      },
      rerender: rerenderSettings,
      onDiag: (action) => {
        ctx.logger.info('diagnostics action', action);
        if (action === 'recheck') {
          if (diagActions) {
            diagActions.recheck();
          }
          refreshDiagnosticStatus(settingsMenu, menuCtx);
          // Toast the result so the user gets feedback. Mirrors
          // .user.js:4585-4588.
          const ok = ctx.diagnostics.isHealthy();
          ctx.ui.showNotification(
            ctx.i18n.t(ok ? 'toast.diag_ok' : 'toast.diag_issues'),
            ok ? 'success' : 'warn',
          );
        } else if (action === 'copy') {
          if (diagActions) {
            void diagActions.copyReport().then((copied) => {
              ctx.ui.showNotification(
                ctx.i18n.t(copied ? 'toast.report_copied' : 'toast.report_copy_failed'),
                copied ? 'success' : 'error',
              );
            });
          }
        } else if (action === 'purge-cache') {
          if (diagActions) {
            void diagActions.purgeCache().then(() => {
              ctx.ui.showNotification(ctx.i18n.t('toast.cache_cleared'), 'info');
              refreshDiagnosticStatus(settingsMenu, menuCtx);
            });
          }
        } else if (action === 'full-reset') {
          if (diagActions) {
            void diagActions.fullReset().then(() => {
              ctx.ui.showNotification(ctx.i18n.t('toast.reset_done'), 'info');
            });
          }
        }
      },
      // Wire the KillSwitch toggles only when a real KillSwitch was
      // injected (the popup uses no-op stubs since it can't trip a
      // foreign content script's discovery anyway).
      setDiscoveryEnabled: killSwitch
        ? (on) => {
            void killSwitch.setDiscoveryEnabled(on);
          }
        : undefined,
      setHealthCheckEnabled: killSwitch
        ? (on) => {
            void killSwitch.setHealthCheckEnabled(on);
          }
        : undefined,
      // In-player surface manages the LIST only; permission grant/reload
      // live in the popup (permissions API is unreachable from content
      // scripts), so grant/reloadCurrentTab stay undefined here.
      mirrors: mirrorsOpt
        ? {
            add: (raw) => mirrorsOpt.add(raw),
            remove: (host) => mirrorsOpt.remove(host),
            list: () => mirrorsOpt.getViewModel().userHosts,
            replaceAll: (hosts) => mirrorsOpt.replaceAll(hosts),
          }
        : undefined,
    });

    refreshDiagnosticStatus(settingsMenu, menuCtx);
    // Re-evaluate flip after the rerender -- modal width can change
    // when the active tab is swapped (Diagnostics tab is wider than
    // General). Cheap, runs only when the menu is open.
    adjustMenuPosition();
    return settingsMenu;
  }

  // Layout applier. Mirrors .user.js:4854-4894 (`applyLayout`) -- see the
  // `applyLayout` member below for the full rationale; that member just
  // delegates here.
  function applyLayoutImpl(): void {
    const pos = ctx.settingsStore.getKey('sliderPosition');
    root.dataset.vsSliderPosition = pos;
    // UX-031: compact mode — CSS keys off this attribute to collapse the
    // panel to [current speed][gear].
    if (ctx.settingsStore.getKey('compactMode') === true) {
      root.dataset.vsCompact = '1';
    } else {
      delete root.dataset.vsCompact;
    }

    const chrome =
      ctx.discovery.resolve('rightControls') || ctx.discovery.resolve('controlsContainer');

    ctx.logger.info(
      `panel.applyLayout: pos=${pos} chrome=${chrome ? chrome.className : 'null'} sliderParent=${sliderContainer.parentElement?.className ?? '(orphan)'}`,
    );

    if (pos === 'video' && chrome) {
      sliderContainer.classList.add('vs-slider-in-chrome');
      if (sliderContainer.parentElement !== chrome || sliderContainer !== chrome.firstChild) {
        try {
          chrome.insertBefore(sliderContainer, chrome.firstChild);
          ctx.logger.info('panel.applyLayout: slider moved into chrome');
        } catch (e) {
          ctx.logger.warn('panel.applyLayout: chrome insert failed', e);
        }
      }
    } else {
      // Audit 2026-05-10: pin button (added v0.3.15) sits between
      // slider and gear in panel layout. Anchor next-sibling check to
      // pinBtn instead of gearWrapper so applyLayout doesn't reorder
      // children to [buttons, pin, slider, gear] every call.
      sliderContainer.classList.remove('vs-slider-in-chrome');
      if (sliderContainer.parentElement !== root || sliderContainer.nextSibling !== pinBtn) {
        try {
          root.insertBefore(sliderContainer, pinBtn);
          ctx.logger.info('panel.applyLayout: slider restored into panel');
        } catch (e) {
          ctx.logger.warn('panel.applyLayout: root insert failed', e);
        }
      }
    }
  }

  // Re-render whenever settings change (language switch, etc.) AND
  // re-apply layout if sliderPosition changed. The settings-menu handlers
  // already invoke ctx.ui.applyLayout() directly on radio click, but the
  // popup (and any future settings-source) updates the store without
  // touching the UiPort -- this subscriber covers that path. Comparing
  // against `lastPos` avoids re-running applyLayout on every unrelated
  // setting toggle (rememberSpeed, language, hotkeys, ...).
  let lastPos = ctx.settingsStore.getKey('sliderPosition');
  let lastCompact = ctx.settingsStore.getKey('compactMode') === true;
  let lastPresetsKey = JSON.stringify(ctx.settingsStore.getKey('speedPresets') ?? []);
  let lastRange = initialRange;
  let lastShowTimeSaved = ctx.settingsStore.getKey('showTimeSaved') !== false;
  const offSubscribe = ctx.settingsStore.subscribe((next) => {
    if (next.sliderPosition !== lastPos) {
      lastPos = next.sliderPosition;
      applyLayoutImpl();
      // Audit 2026-05-10: layout switch can move the gear button — reset
      // so adjustMenuPosition picks fresh flip from the new geometry.
      frozenFlipY = null;
    }
    // UX-031: compact toggled from the popup (or import) — reflect it
    // without requiring a navigation.
    if ((next.compactMode === true) !== lastCompact) {
      lastCompact = next.compactMode === true;
      applyLayoutImpl();
    }
    // Speed-buttons row is reactive on speedPresets — when the user
    // toggles a speed in Settings → General we need to rebuild the row's
    // contents in place. Click handlers live on the outer `buttonsRow`
    // via event delegation, so swapping its CHILDREN doesn't lose the
    // handlers (audit M12).
    const nextPresetsKey = JSON.stringify(next.speedPresets ?? []);
    if (nextPresetsKey !== lastPresetsKey) {
      lastPresetsKey = nextPresetsKey;
      const fresh = renderButtonsRow({
        speeds: resolvePresets(),
        current: ctx.speedStore.current(),
        pinned: computePinnedSpeed(),
        buttonTitle: ctx.i18n.t('panel.button.tooltip'),
      });
      buttonsRow.replaceChildren(...Array.from(fresh.childNodes));
      // FEAT-016: the badge is a child of the row — re-append after wipe.
      buttonsRow.appendChild(timeSaved);
    }
    // Slider range reactive on sliderMin/sliderMax — re-resolve and
    // patch the live <input> in-place. Cheap (no rebuild) and preserves
    // the input's bound listeners. Same `resolveSliderRange` as the
    // initial render so fallback to site defaults stays consistent.
    const nextRange = resolveSliderRange();
    if (nextRange.min !== lastRange.min || nextRange.max !== lastRange.max) {
      lastRange = nextRange;
      setSliderRange(sliderContainer, nextRange.min, nextRange.max);
    }
    // FEAT-016 badge visibility toggled from settings — reflect live.
    const nextShowTimeSaved = next.showTimeSaved !== false;
    if (nextShowTimeSaved !== lastShowTimeSaved) {
      lastShowTimeSaved = nextShowTimeSaved;
      updateTimeSaved(ctx.speedStore.current());
    }
    // Pinned dot is gated on rememberSpeed; refresh whenever the
    // settings change so the user sees the toggle take effect live.
    refreshPinnedButton(buttonsRow, computePinnedSpeed());
    if (isMenuOpen()) {
      rerenderSettings();
    }
  });
  ctx.cleanup.add(offSubscribe);

  return {
    element: root,
    refreshButtons(speed) {
      refreshActiveButton(buttonsRow, speed);
      // Pin tracks the saved/default speed; refresh it on every speed
      // change so a fresh setGlobal() (double-click) lights up the
      // matching pill within the same frame.
      refreshPinnedButton(buttonsRow, computePinnedSpeed());
      refreshChannelButton();
      updateTimeSaved(speed);
    },
    refreshSlider(speed) {
      setSliderValue(sliderContainer, speed);
      updateTimeSaved(speed);
    },
    /** Public API: rerender the modal IF it's currently visible. Called
     *  by the health-checker subscriber in index.ts on every report; we
     *  no-op when the menu is hidden so the modal's rerender chain does
     *  not run continuously in the background. */
    rerenderSettings: () => {
      if (isMenuOpen()) {
        rerenderSettings();
      }
    },
    applyLayout: applyLayoutImpl,
    setGearWarning(on) {
      gearBtn.classList.toggle('has-warning', on);
    },
    dispose() {
      // Audit 2026-05-09 sec C16: also remove orphan notification stack
      // and speed popup that live OUTSIDE root.
      try {
        disposeNotificationStack();
      } catch {
        /* swallow */
      }
      try {
        disposeSpeedPopup();
      } catch {
        /* swallow */
      }
      root.remove();
      sliderContainer.remove();
    },
  };
}
