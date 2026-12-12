/**
 * CSS injection for the in-player UI.
 *
 * Wave 1.8a ships the rules needed for the modules created in this wave
 * (notifications, popup, slider, buttons, settings modal). The full set
 * with per-site theming and player-overlay positioning lives in
 * src/ui/styles-full.css equivalent and gets injected by Wave 1.8c
 * (insertion + layout).
 *
 * Idempotent on the <style> tag id: safe to call multiple times during
 * SPA re-attach.
 */

import type { AppContext } from '../app/context';
import type { Site } from '../app/ports';
import BASE_STYLES from './styles.css?raw';

const STYLE_ID = 'vs-styles';

export function injectStyles(site: Site, container: Document = document): void {
  detectAndApplyTheme(site, container);
  if (container.getElementById(STYLE_ID)) return;
  const style = container.createElement('style');
  style.id = STYLE_ID;
  style.textContent = BASE_STYLES;
  (container.head || container.documentElement).appendChild(style);
}

export function removeStyles(container: Document = document): void {
  container.getElementById(STYLE_ID)?.remove();
  delete container.documentElement.dataset.vsTheme;
}

/**
 * Decide the theme by checking, in order:
 *   1. Explicit theme markers on <html> / <body> (data-theme,
 *      data-color-scheme, .dark / .light / .b-body--dark / .b-body--white
 *      class names) — survives the cold-load race where HDRezka applies
 *      its theme via JS AFTER our content script first runs.
 *   2. Luminance walk from `referenceEl` (panel's parent) up to <html>
 *      with a body-text-color cross-check for sites that keep <body>
 *      visually dark regardless of theme (HDRezka's exact case).
 *   3. OS prefers-color-scheme fallback.
 *   4. Default 'dark' — HDRezka's main skin is dark.
 */
export function detectAndApplyTheme(
  site: Site,
  container: Document = document,
  referenceEl?: Element | null,
): void {
  void site;
  const root = container.documentElement;
  const theme: 'dark' | 'light' =
    detectFromAttributes(root, container.body) ??
    detectByLuminance(referenceEl ?? container.body, container) ??
    preferredColorScheme(container) ??
    'dark';
  // Audit 2026-05-11 W6.3 (PERF-008): idempotent write — skip the
  // observer fire downstream when theme didn't actually change.
  if (root.dataset.vsTheme !== theme) {
    root.dataset.vsTheme = theme;
  }
}

/**
 * Heuristic theme detection from common attribute/class markers on
 * <html> and <body>. Order matters: explicit data-theme wins over
 * class-based detection, and 'dark' wins over 'light' when both happen
 * to be present (HDRezka transitions sometimes leave both classes for
 * a frame). Returns null when nothing recognisable is set.
 */
function detectFromAttributes(root: Element, body: HTMLElement | null): 'dark' | 'light' | null {
  const probes = body ? [root, body] : [root];
  // Explicit data-* attributes first.
  for (const el of probes) {
    const dt = el.getAttribute('data-theme') ?? el.getAttribute('data-color-scheme');
    if (dt === 'dark' || dt === 'light') return dt;
  }
  // HDRezka-specific class markers + generic dark/light classes.
  for (const el of probes) {
    const cl = el.classList;
    if (
      cl.contains('b-body--dark') ||
      cl.contains('dark-theme') ||
      cl.contains('theme-dark') ||
      cl.contains('dark')
    ) {
      return 'dark';
    }
    if (
      cl.contains('b-body--white') ||
      cl.contains('b-body--light') ||
      cl.contains('light-theme') ||
      cl.contains('theme-light') ||
      cl.contains('light')
    ) {
      return 'light';
    }
  }
  return null;
}

function preferredColorScheme(container: Document): 'dark' | 'light' | null {
  try {
    const mql = container.defaultView?.matchMedia?.('(prefers-color-scheme: dark)');
    if (mql) return mql.matches ? 'dark' : 'light';
  } catch {
    /* swallow */
  }
  return null;
}

interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseRgb(s: string | null | undefined): RGBA | null {
  if (!s) return null;
  const m = /rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+))?\s*\)/.exec(s);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] !== undefined ? Number(m[4]) : 1,
  };
}

/**
 * Walk up from `start` finding the first ancestor with an opaque-enough
 * background (alpha >= 0.1). Decide via YIQ luminance (lum > 160 = light).
 * Falls back to body, then to <html>. Returns null when no usable background
 * surfaces -- caller layers on prefers-color-scheme.
 */
function detectByLuminance(start: Element | null, container: Document): 'dark' | 'light' | null {
  const win = container.defaultView;
  if (!win) return null;
  let bg: RGBA | null = null;
  // Walk from the panel's PARENT (mirrors the reference TM script
  // .user.js:1631) — the panel itself is intentionally transparent so
  // starting at the panel would always skip to its parent anyway, but
  // beginning at parentElement makes the "surrounding context" intent
  // explicit. When there's no reference (e.g. popup) we start at body.
  const startFrom = start?.parentElement ?? container.body;
  for (let el: Element | null = startFrom; el; el = el.parentElement) {
    let cs: CSSStyleDeclaration;
    try {
      cs = win.getComputedStyle(el);
    } catch {
      continue;
    }
    const parsed = parseRgb(cs.backgroundColor);
    if (parsed && parsed.a >= 0.1) {
      bg = parsed;
      break;
    }
  }
  if (!bg && container.body) {
    const bodyBg = parseRgb(win.getComputedStyle(container.body).backgroundColor);
    if (bodyBg && bodyBg.a >= 0.1) bg = bodyBg;
  }
  if (!bg) {
    const htmlBg = parseRgb(win.getComputedStyle(container.documentElement).backgroundColor);
    if (htmlBg && htmlBg.a >= 0.1) bg = htmlBg;
  }
  if (!bg) return null;
  const lum = 0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b;
  let theme: 'dark' | 'light' = lum > 160 ? 'light' : 'dark';

  // Cross-check against body's text color. Some sites (HDRezka in
  // particular) keep <body> at a fixed near-black background regardless
  // of theme — the visible page colour is painted by inner content
  // wrappers. When that happens our luminance walk locks onto the dark
  // body bg and reports 'dark' even on the visually light skin. Body's
  // *text* color flips correctly across themes (white text on dark,
  // dark text on light), so we use it to disambiguate borderline cases:
  // if the bg lum is near-black BUT body text is dark too, the page is
  // really light. Threshold lum<60 picks up the rgb(2,5,14) HDRezka
  // body without false-flagging genuine dark themes (which usually have
  // lum 20-50 AND white text).
  if (lum < 60 && container.body) {
    try {
      const bodyText = parseRgb(win.getComputedStyle(container.body).color);
      if (bodyText) {
        const textLum = 0.299 * bodyText.r + 0.587 * bodyText.g + 0.114 * bodyText.b;
        if (textLum < 120) theme = 'light';
      }
    } catch {
      /* swallow */
    }
  }
  return theme;
}

/**
 * Watch for theme changes triggered by:
 *   1. OS-level prefers-color-scheme toggle (matchMedia listener)
 *   2. Host site toggling its own theme via class / data-theme / [dark]
 *      attribute on <html> or <body> (MutationObserver, attribute-only,
 *      no subtree -- cheap)
 *   3. SPA navigation (caller invokes the returned function on each nav)
 *
 * Returns a `reapplyTheme` function the orchestrator calls inside
 * `reattach()` so theme also re-evaluates after each yt-navigate-finish.
 *
 * All listeners + observers register against ctx.cleanup so they vanish
 * on extension reload / dispose. Mirrors .user.js:1678-1750 theme-watch
 * scaffolding.
 */
export function installThemeWatcher(
  site: Site,
  ctx: AppContext,
  referenceEl: () => Element | null = () => null,
): () => void {
  // Debounce so a burst of mutations / a single click that fires multiple
  // listeners doesn't run reapply() ten times in a frame.
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  const reapply = (): void => {
    try {
      detectAndApplyTheme(site, document, referenceEl());
    } catch (e) {
      ctx.logger.warn('theme: reapply failed', e);
    }
  };
  const scheduleRecheck = (delay = 120): void => {
    if (recheckTimer) clearTimeout(recheckTimer);
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      reapply();
    }, delay);
  };

  if (typeof window.matchMedia === 'function') {
    try {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const handler = (): void => scheduleRecheck(100);
      mql.addEventListener('change', handler);
      ctx.cleanup.add(() => {
        try {
          mql.removeEventListener('change', handler);
        } catch {
          /* swallow */
        }
      });
    } catch {
      /* swallow -- ancient browser */
    }
  }

  // MutationObserver — watches the most common theme-toggle mechanisms:
  // class swaps (`b-body--dark` etc.), data-theme/data-color-scheme attrs,
  // inline style changes (CSS-var swap on body/html), and the legacy
  // `[dark]` boolean attribute YouTube once used.
  const themeObserver = new MutationObserver(() => scheduleRecheck(120));
  const observerConfig: MutationObserverInit = {
    attributes: true,
    attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'dark', 'style'],
  };
  themeObserver.observe(document.documentElement, observerConfig);
  if (document.body) themeObserver.observe(document.body, observerConfig);
  ctx.cleanup.addObserver(themeObserver);

  // Click fallback (capture-phase). Some sites toggle theme through pure
  // JS state — they update CSS variables on a <style> element or swap
  // class on a non-watched node — and the MutationObserver above misses
  // it. After ANY click we re-check after ~250 ms so a CSS-transition
  // has time to settle. Mirrors .user.js:1719-1722.
  // Audit 2026-05-09 perf O8: scope click-listener to plausible
  // theme-toggle targets only. The previous unconditional handler fired
  // scheduleRecheck on every click sitewide (pagination, episode select,
  // comment expand, ad clicks), each scheduling a forced-style-recompute
  // chain (luminance walk + getComputedStyle ×N). HDRezka's theme
  // toggles always live in elements with one of the heuristic selectors
  // below; everything else is a false positive.
  const THEME_CLICK_SELECTOR =
    '[data-theme-toggle], [data-action*="theme"], [class*="theme"], [class*="skin"], [class*="dark"], [class*="light"]';
  ctx.cleanup.addEventListener(
    document,
    'click',
    (event) => {
      const target = (event as Event).target;
      if (!(target instanceof Element)) return;
      if (target.closest(THEME_CLICK_SELECTOR)) {
        scheduleRecheck(250);
      }
    },
    { capture: true },
  );

  // Cold-load race fix. HDRezka applies its theme via JS that runs AFTER
  // our content script's first `injectStyles()` call — at document_idle
  // the body still inherits default light styles, so the initial detect
  // misjudges a dark-theme reload as 'light' (and persists that wrong
  // value to lastSeenTheme, which then poisons the popup).
  // We schedule deferred re-checks at progressively longer delays to
  // catch the theme as soon as the host script applies it. window.load
  // is the strongest backstop — by then all site scripts have finished.
  // Audit 2026-05-09 perf O9: structured retry that short-circuits as
  // soon as HDRezka's theme class appears on documentElement/body.
  // Previously three independent `scheduleRecheck(0)` timers ran
  // unconditionally, each cancelling and rescheduling the inner debounce
  // — a setTimeout/clearTimeout churn that defeats the debounce purpose
  // AND triggers a luminance walk after the class is already known.
  const COLD_LOAD_DELAYS = [200, 500, 1200] as const;
  const tryDetectThemeClass = (attempt: number): void => {
    if (ctx.cleanup.isDisposed) return;
    if (detectFromAttributes(document.documentElement, document.body) !== null) {
      // Class is set; one final reapply locks it in then we stop.
      reapply();
      return;
    }
    if (attempt < COLD_LOAD_DELAYS.length) {
      ctx.cleanup.setTimeout(() => tryDetectThemeClass(attempt + 1), COLD_LOAD_DELAYS[attempt]!);
    } else {
      // Last attempt — even if class never appeared, run reapply once
      // so luminance fallback still gets a shot.
      scheduleRecheck(0);
    }
  };
  tryDetectThemeClass(0);
  if (document.readyState !== 'complete') {
    const onLoad = (): void => scheduleRecheck(100);
    window.addEventListener('load', onLoad, { once: true });
    ctx.cleanup.add(() => {
      try {
        window.removeEventListener('load', onLoad);
      } catch {
        /* swallow */
      }
    });
  }

  ctx.cleanup.add(() => {
    if (recheckTimer) {
      clearTimeout(recheckTimer);
      recheckTimer = null;
    }
  });

  return reapply;
}

// Compact base ruleset with explicit theme handling.
//
// Theme is decided by detectAndApplyTheme() (called from bootstrap) which
// writes `data-vs-theme="dark"|"light"` onto `<html>`. The decision rule:
//   - RuTube: always dark (RuTube has no light mode)
//   - YouTube: read its own `[dark]` attribute, default light otherwise
// CSS keys off `data-vs-theme` so labels + slider track adapt to the
// surrounding page colour (the panel itself is transparent).
//
// Per-site accent: --vs-accent overridden via the `[data-vs-site]`
// attribute the panel itself carries (see panel.ts), so YouTube gets red
// and RuTube its blue.
