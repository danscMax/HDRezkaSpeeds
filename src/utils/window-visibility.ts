// canon-source: web-css/window-visibility@1.0.0
/**
 * Pause CSS animation loops while the document is hidden (SharedCanons P28).
 * Ref-counted per className so multiple mounts share one visibilitychange listener
 * and only clear the class when the last disposer runs.
 */
const activeCounts = new Map<string, number>();
const activeListeners = new Map<string, () => void>();

export function pauseAnimationsWhenHidden(className = 'iv-window-hidden'): () => void {
  if (typeof document === 'undefined' || !document.documentElement) {
    return () => {};
  }
  const prev = activeCounts.get(className) ?? 0;
  activeCounts.set(className, prev + 1);

  if (prev === 0) {
    const sync = () => {
      document.documentElement?.classList.toggle(className, document.hidden);
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    activeListeners.set(className, sync);
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const next = (activeCounts.get(className) ?? 1) - 1;
    if (next > 0) {
      activeCounts.set(className, next);
      return;
    }
    activeCounts.delete(className);
    const listener = activeListeners.get(className);
    if (listener) {
      document.removeEventListener('visibilitychange', listener);
      activeListeners.delete(className);
    }
    document.documentElement?.classList.remove(className);
  };
}
