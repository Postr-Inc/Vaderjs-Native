import type { Fiber } from "vaderjs-native/core/dom";

/** Internal hook slot used by all hooks. */
export interface Hook {
  state?: any;
  queue?: any[];
  deps?: any[];
  _cleanupFn?: Function;
  memoizedValue?: any;
  current?: any;
}

// These are set by renderer.ts to avoid circular imports at module level.
export interface HookRuntime {
  getWipFiber: () => Fiber | null;
  getHookIndex: () => number;
  setHookIndex: (i: number) => void;
  scheduleRender: () => void;
  getCurrentRoot: () => Fiber | null;
  getWipRoot: () => Fiber | null;
  setWipRoot: (f: Fiber | null) => void;
  setNextUnitOfWork: (f: Fiber | null) => void;
  clearDeletions: () => void;
}

let runtime: HookRuntime | null = null;

/** Called once from renderer.ts during bootstrap. */
export function __bindHookRuntime(rt: HookRuntime): void { runtime = rt; }

function requireRuntime(): HookRuntime {
  if (!runtime) throw new Error("VaderJS hooks runtime not initialized.");
  return runtime;
}

function markDirty(hooks: any): void {
  if (!hooks) return;
  hooks.dirty = true;
  let f = hooks.__owner;
  while (f) {
    if (f._childDirty) break;
    f._childDirty = true;
    f = f.parent;
  }
}

/**
 * Returns a stateful value and a setter. Calling the setter schedules a
 * re-render of the owning component. Functional updates are supported.
 *
 * @example
 * const [count, setCount] = useState(0);
 * setCount(c => c + 1);
 */
export function useState<T>(initial: T | (() => T)): [T, (action: T | ((prev: T) => T)) => void] {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  const hooks = wipFiber.hooks!;
  let idx = rt.getHookIndex();
  let hook = hooks[idx];
  if (!hook) {
    hook = { state: typeof initial === "function" ? (initial as () => T)() : initial, queue: [] };
    hooks[idx] = hook;
  }
  const captured = hook;
  const setState = (action: T | ((prev: T) => T)) => {
    const prev = captured.state as T;
    const next = typeof action === "function" ? (action as (p: T) => T)(prev) : action;
    if (Object.is(prev, next)) return;
    captured.state = next;
    markDirty(hooks);
    const currentRoot = rt.getCurrentRoot();
    if (!currentRoot) return;
    if (!rt.getWipRoot()) {
      const newRoot: Fiber = { dom: currentRoot.dom, props: currentRoot.props, alternate: currentRoot };
      rt.setWipRoot(newRoot);
      rt.clearDeletions();
      rt.setNextUnitOfWork(newRoot);
    }
    rt.scheduleRender();
  };
  rt.setHookIndex(idx + 1);
  return [hook.state, setState];
}

/**
 * Runs a side effect after render. Effects run asynchronously and can return
 * a cleanup function. Re-runs whenever `deps` change.
 *
 * @example
 * useEffect(() => {
 *   const id = setInterval(tick, 1000);
 *   return () => clearInterval(id);
 * }, []);
 */
export function useEffect(callback: Function, deps?: any[]): void {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  const idx = rt.getHookIndex();
  let hook = wipFiber.hooks![idx];
  if (!hook) { hook = { deps: undefined, _cleanupFn: undefined }; wipFiber.hooks![idx] = hook; }
  const hasChanged = hook.deps === undefined || !deps || deps.some((d, i) => !Object.is(d, hook!.deps![i]));
  if (hasChanged) {
    if (hook._cleanupFn) hook._cleanupFn();
    setTimeout(() => {
      const nc = callback();
      hook!._cleanupFn = typeof nc === "function" ? nc : undefined;
    }, 0);
  }
  hook.deps = deps;
  rt.setHookIndex(idx + 1);
}

/**
 * Synchronous variant of `useEffect`, executed immediately after the commit
 * phase (before the browser paints). Use for measuring layout or mutating DOM.
 */
export function useLayoutEffect(callback: Function, deps?: any[]): void {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  const idx = rt.getHookIndex();
  let hook = wipFiber.hooks![idx];
  if (!hook) { hook = { deps: undefined, _cleanupFn: undefined }; wipFiber.hooks![idx] = hook; }
  const hasChanged = hook.deps === undefined || !deps || deps.some((d, i) => !Object.is(d, hook!.deps![i]));
  if (hasChanged) {
    if (hook._cleanupFn) hook._cleanupFn();
    const c = callback();
    hook._cleanupFn = typeof c === "function" ? c : undefined;
  }
  hook.deps = deps;
  rt.setHookIndex(idx + 1);
}

/**
 * Returns a mutable ref object whose `.current` persists across renders.
 *
 * @example
 * const inputRef = useRef<HTMLInputElement>(null);
 */
export function useRef<T>(initial: T): { current: T } {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  const idx = rt.getHookIndex();
  let hook = wipFiber.hooks![idx];
  if (!hook) { hook = { current: initial }; wipFiber.hooks![idx] = hook; }
  rt.setHookIndex(idx + 1);
  return hook as { current: T };
}

/**
 * Memoizes an expensive computation. Recomputes only when `deps` change.
 *
 * @example
 * const sorted = useMemo(() => [...items].sort(byName), [items]);
 */
export function useMemo<T>(factory: () => T, deps?: any[]): T {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  const idx = rt.getHookIndex();
  let hook = wipFiber.hooks![idx];
  if (!hook) { hook = { memoizedValue: factory(), deps }; wipFiber.hooks![idx] = hook; }
  const hasChanged = hook.deps === undefined || !deps || deps.some((d, i) => !Object.is(d, hook!.deps![i]));
  if (hasChanged) { hook.memoizedValue = factory(); hook.deps = deps; }
  rt.setHookIndex(idx + 1);
  return hook.memoizedValue;
}

/**
 * Memoizes a callback so its identity stays stable across renders unless
 * `deps` change.
 */
export function useCallback<T extends Function>(cb: T, deps?: any[]): T {
  return useMemo(() => cb, deps);
}

/**
 * Reducer-based state hook (Redux-style). Returns the current state and a
 * `dispatch` function.
 */
export function useReducer<S, A>(reducer: (state: S, action: A) => S, initialState: S): [S, (action: A) => void] {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  const hooks = wipFiber.hooks!;
  const idx = rt.getHookIndex();
  let hook = hooks[idx];
  if (!hook) { hook = { state: initialState, queue: [] }; hooks[idx] = hook; }
  const captured = hook;
  const dispatch = (action: A) => {
    const next = reducer(captured.state as S, action);
    if (Object.is(captured.state, next)) return;
    captured.state = next;
    markDirty(hooks);
    const currentRoot = rt.getCurrentRoot();
    if (!rt.getWipRoot() && currentRoot) {
      const newRoot: Fiber = { dom: currentRoot.dom, props: currentRoot.props, alternate: currentRoot };
      rt.setWipRoot(newRoot);
      rt.clearDeletions();
      rt.setNextUnitOfWork(newRoot);
    }
    if (currentRoot) rt.scheduleRender();
  };
  rt.setHookIndex(idx + 1);
  return [hook.state, dispatch];
}

/** Contexts are small structural objects — this interface is reused by renderer. */
export interface Context<T> { _defaultValue: T; Provider: Function & { _context: Context<T> }; }

/**
 * Reads the current value from a `Context` by walking up the fiber tree.
 * Falls back to the context's default value if no `<Provider>` is found.
 */
export function useContext<T>(Context: Context<T>): T {
  const rt = requireRuntime();
  const wipFiber = rt.getWipFiber();
  if (!wipFiber) throw new Error("Hooks can only be called inside a Vader.js function component.");
  let fiber: Fiber | undefined = wipFiber.parent;
  while (fiber) {
    if (fiber.type && (fiber.type as any)._context === Context) return fiber.props.value;
    fiber = fiber.parent;
  }
  return Context._defaultValue;
}

/**
 * Creates a new context object with a default value.
 *
 * @example
 * const ThemeContext = createContext("light");
 * <ThemeContext.Provider value="dark"><App /></ThemeContext.Provider>;
 */
export function createContext<T>(defaultValue: T): Context<T> {
  const context: Context<T> = {
    _defaultValue: defaultValue,
    Provider: function Provider({ children }: { children: any }) { return children as any; } as any,
  };
  (context.Provider as any)._context = context;
  return context;
}