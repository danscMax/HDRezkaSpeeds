/**
 * Pure domain and cross-module data contracts.
 *
 * Lives at the bottom of the dependency graph (zero imports from other `src/`
 * modules) so `app/ports.ts`, `storage/`, `discovery/`, `speed/`, `health/`,
 * `sites/`, and `ui/` can share exact data shapes without circular module
 * dependencies.
 */

export type Site = 'hdrezka';

export type Lang = 'en' | 'ru';

/**
 * One key-combo entry. Matches the legacy userscript shape verbatim
 * so page-localStorage migration is a no-op deserialise.
 */
export interface Hotkey {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** KeyboardEvent.code, e.g. "KeyC", "Insert", "ArrowUp". */
  key: string;
}

/** Where the speed slider is rendered relative to the speed buttons. */
export type SliderPosition = 'right' | 'bottom' | 'video';

/**
 * The full settings object persisted under `<site>-speed-settings`. A user
 * who installed the extension without the userscript starts from
 * `defaultSettings(lang)`.
 */
export interface Settings {
  sliderPosition: SliderPosition;
  rememberSpeed: boolean;
  language: Lang;
  hotkeys: {
    speedUp: Hotkey[];
    speedDown: Hotkey[];
    /** FEAT-011: jump straight back to 1.0x. Optional; absent in pre-0.5 settings. */
    resetSpeed?: Hotkey[];
    /** FEAT-012: swap between the current speed and the previously active one. */
    toggleLast?: Hotkey[];
    /** FEAT-014: seek by +-seekSeconds. Unbound by default. */
    seekForward?: Hotkey[];
    seekBack?: Hotkey[];
  };
  /** Visible set of speed-preset buttons in the in-player panel. */
  speedPresets: number[];
  /** Hotkey step in playback rate units (0.01..1.0). Default 0.1. */
  speedStep: number;
  /** User-configured slider lower bound. Undefined uses site default. */
  sliderMin?: number;
  /** User-configured slider upper bound. Undefined uses site default. */
  sliderMax?: number;
  /** UX-031: compact panel mode (current speed button + gear only). */
  compactMode?: boolean;
  /** FEAT-015: remember chosen speed per content item (HDRezka title). */
  rememberPerVideo?: boolean;
  /** FEAT-013: keep audio pitch constant while changing speed (default true). */
  preservePitch?: boolean;
  /** FEAT-014: seconds jumped by seekForward / seekBack hotkeys (1..120). */
  seekSeconds?: number;
  /** FEAT-017: Web Audio gain multiplier, 1.0 (off) .. 3.0. */
  volumeBoost?: number;
  /** FEAT-016: show the "finish N earlier" badge next to speed buttons at >1x. */
  showTimeSaved?: boolean;
  /** FEAT-020: cover other monitors while a video plays in native fullscreen. */
  dimOtherScreens?: boolean;
  /** FEAT-020 fill level in percent, 0..100. 100 = pure black. */
  dimLevel?: number;
  /** Opt-in: auto-follow any HDRezka mirror via broad content script + DOM check. */
  autoFollowMirrors?: boolean;
  /** Last theme detected on the host page, mirrored for toolbar popup parity. */
  lastSeenTheme?: 'dark' | 'light';
  /** Set after a successful one-time TM-import on first run. */
  __migrated_from_tm?: boolean;
  /** Defense-in-depth toggles persisted from Settings -> Diagnostics. */
  healing?: {
    discoveryEnabled?: boolean;
    healthCheckEnabled?: boolean;
  };
}

/** Promise-based key-value persistence contract backing stores and caches. */
export interface StorageAdapter {
  /** Resolve to the stored value, or `defaultValue` if the key is absent. */
  get<T>(key: string, defaultValue: T): Promise<T>;
  /** Persist value. Resolves once the write is committed. */
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export type SelectorKey =
  | 'video'
  | 'playerContainer'
  | 'controlsContainer'
  | 'leftControls'
  | 'rightControls'
  | 'infoElem';

export type DiscoverySource = 'cache' | 'exact' | 'substring' | 'ancestor' | 'heuristic';

export interface DiscoveryMetrics {
  cacheHits: number;
  cacheMisses: number;
  cachePurges: number;
  /** Last source per key, e.g. { video: 'cache', playerContainer: 'heuristic' }. */
  lastBySource: Partial<Record<SelectorKey, DiscoverySource | null>>;
}

export interface RatechangeEvent {
  at: number;
  from: number | null;
  to: number | null;
}

export interface HealthChecks {
  video_found: boolean;
  video_ready: boolean;
  /** True when video.played.length > 0 -- the user has actually started it. */
  playback_started: boolean;
  playerContainer_found: boolean;
  playerContainer_valid: boolean;
  infoElem_found: boolean;
  /** Our panel root present in the DOM. */
  container_inserted: boolean;
  container_visible: boolean;
  speed_button_count: number;
  /** True when video.playbackRate matches the expected speed (within 0.02). */
  speed_applied: boolean;
  ratechange_revert_per_minute: number;
  cache_hits: number;
  cache_misses: number;
  cache_purges: number;
}

export interface KillSwitchSnapshot {
  discoveryEnabled: boolean;
  healthCheckEnabled: boolean;
}

export interface SpeedMemorySnapshot {
  /** Whether the per-content setting is on. */
  enabled: boolean;
  /** Key for the current page, or null when the content is not identified. */
  key: string | null;
  /** Speed stored for that key, or null when nothing is stored yet. */
  remembered: number | null;
  /** The saved global speed -- what plays where no memory exists. */
  global: number;
  /** Speed actually playing right now. */
  playing: number | null;
}

/**
 * Diagnostic report shape -- PII-redacted JSON the user can copy from the
 * Diagnostics tab.
 */
export interface DiagnosticReport {
  schema_version: 1;
  generated_at: string;
  script_version: string;
  site: Site;
  hostname: string;
  url_redacted: string;
  user_agent: string;
  language: string;
  viewport: { w: number; h: number };
  /** Convenience: derived from checks but pre-computed for diff tools. */
  healthy: boolean;
  /** Distinguishes "video not started yet" from "actually broken". */
  isWaiting: boolean;
  checks: HealthChecks;
  ratechange_log_tail: RatechangeEvent[];
  discovery: DiscoveryMetrics;
  kill_switch: KillSwitchSnapshot;
  /** Rough textual issue summaries for diag-status warn details. */
  issues: string[];
  /** Used by diag-status to render the "last check" timestamp. */
  lastCheckTime?: string;
  /** Per-content memory snapshot for this page. */
  speed_memory: SpeedMemorySnapshot;
}
