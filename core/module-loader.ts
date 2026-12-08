/**
 * Deduplicating lazy-module loader for the VaderJS runtime.
 *
 * - Concurrent calls for the same `name` share one in-flight promise.
 * - Resolved modules are cached for the lifetime of the page.
 * - Failed loads are evicted so a later call can retry.
 *
 * This is what makes chunked (split) delivery safe: the app pays for a chunk
 * only the first time it asks for that subsystem, and re-asking never
 * re-downloads or re-evaluates.
 */

/** A factory that produces a promise resolving to a module (usually `() => import(...)`). */
export type ModuleLoader<T> = () => Promise<T>;

const moduleCache = new Map<string, Promise<unknown>>();

/**
 * Loads a module by `name`, caching the resulting promise.
 * If the loader rejects, the cache entry is dropped so the next call retries.
 *
 * @typeParam T  - The module's exported shape.
 * @param name   - Cache key (unique per chunk, e.g. `"router"`).
 * @param loader - `() => import("./chunks/router")`.
 * @returns The resolved module.
 *
 * @example
 * const router = await loadModule("router", () => import("./chunks/router"));
 */
export function loadModule<T>(name: string, loader: ModuleLoader<T>): Promise<T> {
  const cached = moduleCache.get(name);
  if (cached) return cached as Promise<T>;

  const promise = loader().catch((error) => {
    // Allow retry if loading fails (network blip, chunk hash mismatch, etc.).
    moduleCache.delete(name);
    throw error;
  });

  moduleCache.set(name, promise);
  return promise;
}

/**
 * Fire-and-forget variant — kicks off the load but does not await it.
 * Useful for warming a chunk during idle time or on route-enter prefetch.
 *
 * @example
 * preloadModule("router", () => import("./chunks/router"));
 */
export function preloadModule<T>(name: string, loader: ModuleLoader<T>): void {
  void loadModule(name, loader);
}

/**
 * Returns the already-cached promise for `name`, or `undefined`.
 * Useful for diagnostics and for deciding whether to prefetch.
 */
export function peekModule<T>(name: string): Promise<T> | undefined {
  return moduleCache.get(name) as Promise<T> | undefined;
}

/**
 * Clears the module cache. Intended for tests and hard reset flows only —
 * clearing at runtime will cause the chunk to be re-requested (though the
 * browser HTTP cache will still serve it).
 */
export function clearModuleCache(): void {
  moduleCache.clear();
}