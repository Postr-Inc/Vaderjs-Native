import type { Fiber } from "vaderjs-native/core/dom";

export type CommitKind = "mount" | "update";

export interface RenderCompleteInfo {
  durationMs: number;
  processedUnits: number;
  committedNodes: number;
  kind: CommitKind;
}

export const RENDER_BUDGET_MS = 8;
export const MAX_UNITS_PER_SLICE = Infinity;
export const MAX_COMMIT_NODES_PER_SLICE = Infinity;

const renderCompleteListeners = new Set<(info: RenderCompleteInfo) => void>();

/**
 * Subscribes to render-completion events (useful for benchmarks and profiling).
 *
 * @returns An unsubscribe function.
 *
 * @example
 * const off = onRenderComplete(info => console.log(info.durationMs));
 */
export function onRenderComplete(fn: (info: RenderCompleteInfo) => void): () => void {
  renderCompleteListeners.add(fn);
  return () => renderCompleteListeners.delete(fn);
}

export function emitRenderComplete(info: RenderCompleteInfo): void {
  for (const fn of renderCompleteListeners) {
    try { fn(info); } catch (e) { console.error(e); }
  }
}

/** Snapshot of the renderer's current workload. */
export interface VaderRendererStats {
  generation: number;
  processedUnits: number;
  committedNodes: number;
  lastRenderDuration: number;
  pendingUnits: number;
  pendingDeletions: number;
  workerSupported: boolean;
}

export const rendererStats: VaderRendererStats = {
  generation: 0,
  processedUnits: 0,
  committedNodes: 0,
  lastRenderDuration: 0,
  pendingUnits: 0,
  pendingDeletions: 0,
  workerSupported: typeof Worker !== "undefined",
};

// ─────────────────────────────────────────────────────────────────────────
// Scheduler channel + hooks to the renderer's performWork.
// The renderer binds its actual work loop via `bindSchedulerWork`.
// ─────────────────────────────────────────────────────────────────────────
type WorkFn = () => void;
let boundWork: WorkFn | null = null;
export function bindSchedulerWork(fn: WorkFn): void { boundWork = fn; }

let scheduledCallback: any = null;
let isRenderScheduled = false;

let schedulerChannel: MessageChannel | null = null;
if (typeof MessageChannel !== "undefined") {
  schedulerChannel = new MessageChannel();
  schedulerChannel.port1.onmessage = () => {
    scheduledCallback = null;
    isRenderScheduled = false;
    boundWork?.();
  };
}

export function cancelScheduledWork(): void {
  if (scheduledCallback != null) {
    scheduledCallback = null;
    isRenderScheduled = false;
  }
}

export function scheduleWork(): void {
  if (isRenderScheduled) return;
  isRenderScheduled = true;
  if (schedulerChannel) {
    schedulerChannel.port2.postMessage(null);
    scheduledCallback = -1;
  } else {
    scheduledCallback = setTimeout(() => {
      scheduledCallback = null;
      isRenderScheduled = false;
      boundWork?.();
    }, 0);
  }
}

/** Unused placeholder to keep a named export so bundlers don't tree-shake order. */
export type { Fiber };