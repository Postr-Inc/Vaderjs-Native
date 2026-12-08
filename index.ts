/**
 * VaderJS runtime entry.
 *
 * Eagerly ships only the renderer + hooks + element helpers. Every other
 * subsystem (router, animation, storage, http, dialog, native, worker) is
 * exposed via a lazy accessor that resolves through `loadModule`, so the
 * browser downloads each subsystem at most once and only when first used.
 *
 * Any app that does `import * as Vader from "vaderjs-native"` gets the core
 * payload immediately and pulls in core on demand:
 *
 *   const { navigate } = await Vader.loadRouter();
 *   const { FS } = await Vader.loadStorage();
 */

// ─── Shared core imports (used by the sync convenience wrappers below) ────
import { loadModule, preloadModule, peekModule, clearModuleCache } from "./core/module-loader";
import {
  useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback,
  useReducer, useContext, createContext,
} from "./core/hooks";
import {
  createElement, createTextElement, Fragment, component,
  Switch, Match, Show, For,
} from "./core/element";
import { render, update, DevTools } from "./core/render";
import { ErrorBoundary, useErrorBoundary, reportError, isDevMode } from "./core/error-boundary";
import { onRenderComplete } from "./core/scheduler";
import type { VNode } from "./core/element";

export { FS, secureStore } from "./core/storage";
// ─── Eager core re-exports (renderer + hooks + element) ───────────────────
export {
  createElement, createTextElement, Fragment, component,
  Switch, Match, Show, For, WindowList,  lazy,
} from "./core/element";
export type { VNode } from "./core/element";

export {
  useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback,
  useReducer, useContext, createContext,
} from "./core/hooks";

export {
   platform
} from "./core/storage";
export type { Context, Hook } from "./core/hooks";
export { nativeHttp } from "./core/http";    
 
export { render, update, DevTools } from "./core/render";

export { ErrorBoundary, useErrorBoundary, reportError, isDevMode } from "./core/error-boundary";
export {   App, usePermission } from "./core/native";
export { onRenderComplete } from "./core/scheduler";
export type { RenderCompleteInfo, VaderRendererStats, CommitKind } from "./core/scheduler";

// ─── Lazy subsystem accessors ─────────────────────────────────────────────
// Relative paths ("./core/…") so the runtime can be bundled by esbuild
// with splitting:true. The generated files land under src/vader/core/…
// and are picked up by the import map at app-runtime.

/**
 * Loads the router chunk (`navigate`, `Link`).
 *
 * @example
 * const { navigate } = await loadRouter();
 */
export const loadRouter = () =>
  loadModule("router", () => import("./core/router"));

/** Loads the animation chunk (`nextFrame`, `tween`, `afterPaint`). */
export const loadAnimation = () =>
  loadModule("animation", () => import("./core/animation"));

/** Loads the storage chunk (`secureStore`, `FS`, `useLocalStorage`). */
export const loadStorage = () =>
  loadModule("storage", () => import("./core/storage"));

/** Loads the HTTP chunk (`nativeHttp`, plus `useQuery` re-exported from core). */
export const loadHttp = () =>
  loadModule("http", () => import("./core/http"));

/** Loads the dialog chunk (`useDialog`, `showToast`). */
export const loadDialog = () =>
  loadModule("dialog", () => import("./core/dialog"));

/** Loads the native chunk (`platform`, `App`, `usePermission`). */
export const loadNative = () =>
  loadModule("native", () => import("./core/native"));

/** Loads the worker chunk (`runWorkerTask`). */
export const loadWorker = () =>
  loadModule("worker", () => import("./core/worker"));

// ─── Preload helpers (fire-and-forget) ────────────────────────────────────
/** Prefetch the router chunk without awaiting. Useful on hover of a nav link. */
export const preloadRouter = () => preloadModule("router", () => import("./core/router"));
export const preloadAnimation = () => preloadModule("animation", () => import("./core/animation"));
export const preloadStorage = () => preloadModule("storage", () => import("./core/storage"));
export const preloadHttp = () => preloadModule("http", () => import("./core/http"));
export const preloadDialog = () => preloadModule("dialog", () => import("./core/dialog"));
export const preloadNative = () => preloadModule("native", () => import("./core/native"));
export const preloadWorker = () => preloadModule("worker", () => import("./core/worker"));

/** Inspect the module cache without triggering loads. */
export { peekModule, clearModuleCache };

// ─── Convenience sync wrappers ────────────────────────────────────────────
// These use the EAGER imports above, so they don't force a chunk download.
// State lives in the main chunk; only the data-fetching / routing behavior
// defers to a chunk on first real use.

/**
 * `useState` variant that persists to `localStorage`.
 *
 * @example
 * const [theme, setTheme] = useLocalStorage("theme", "light");
 */
export function useLocalStorage<T>(key: string, initialValue: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try { const item = localStorage.getItem(key); return item ? JSON.parse(item) : initialValue; }
    catch { return initialValue; }
  });
  return [value, (v: T) => {
    try { setValue(v); localStorage.setItem(key, JSON.stringify(v)); }
    catch (e) { console.error("useLocalStorage write failed", e); }
  }];
}

/**
 * Fetches JSON from `url` with caching + loading/error state. Uses the browser
 * `fetch` directly so the HTTP chunk stays lazy for apps that don't call it.
 *
 * @example
 * const { data, loading, error, refetch } = useQuery<User[]>("/api/users");
 */
export function useQuery<T>(
  url: string,
  cacheOptions: { expiryMs?: number; enabled?: boolean } = {}
): { data: T | null; loading: boolean; error: Error | null; refetch: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const { enabled = true, expiryMs = 5 * 60 * 1000 } = cacheOptions;
  const merged = useMemo(() => ({ enabled, expiryMs }), [enabled, expiryMs]);
  const cache = useRef<Map<string, { data: any; timestamp: number }>>(new Map());

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      if (merged.enabled) {
        const cached = cache.current.get(url);
        if (cached && Date.now() - cached.timestamp < merged.expiryMs) {
          setData(cached.data);
          setLoading(false);
          return;
        }
      }
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP error! status: ${res.status}`);
      const result = await res.json();
      if (merged.enabled) cache.current.set(url, { data: result, timestamp: Date.now() });
      setData(result);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoading(false);
    }
  }, [url, merged]);

  useEffect(() => { fetchData(); }, [fetchData]);
  return { data, loading, error, refetch: fetchData };
}

/**
 * Client-side navigation link. Defers the actual navigation logic to the
 * router chunk on first click so the router code stays lazy.
 *
 * @example
 * <Link to="/settings">Settings</Link>;
 */
export function Link(props: { to: string; className?: string; children: any[] }): VNode {
  const handleClick = (e: MouseEvent) => {
    e.preventDefault();
    loadRouter().then(({ navigate }) => navigate(props.to));
  };
  return createElement("a", { href: props.to, onClick: handleClick, className: props.className }, ...props.children);
}

/**
 * Programmatic navigation. Defers to the router chunk.
 *
 * @example
 * navigate("/settings");
 */
export function navigate(path: string): void {
  loadRouter().then(({ navigate }) => navigate(path));
}