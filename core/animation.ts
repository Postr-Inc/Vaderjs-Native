/**
 * Animation chunk (lazy-loaded).
 * Small helpers on top of `requestAnimationFrame` for tweening and
 * post-paint scheduling.
 */

/**
 * Runs `fn(timestamp)` on the next animation frame.
 *
 * @example
 * await nextFrame(); // wait one paint
 */
export function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

/**
 * Simple linear tween from `from` → `to` over `durationMs`.
 * Returns a promise that resolves with the final value.
 *
 * @example
 * const opacity = await tween(0, 1, 300, v => el.style.opacity = String(v));
 */
export function tween(
  from: number,
  to: number,
  durationMs: number,
  onFrame: (value: number) => void
): Promise<number> {
  const start = performance.now();
  return new Promise((resolve) => {
    function frame(now: number) {
      const t = Math.min(1, (now - start) / durationMs);
      const v = from + (to - from) * t;
      onFrame(v);
      if (t < 1) requestAnimationFrame(frame);
      else resolve(to);
    }
    requestAnimationFrame(frame);
  });
}

/** Schedules a callback after the browser has painted (double-rAF). */
export function afterPaint(fn: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(() => fn()));
}