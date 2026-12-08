import { createDom, updateDom, type Fiber } from "vaderjs-native/core/dom";
import type { VNode } from "vaderjs-native/core/element";
import {
  RENDER_BUDGET_MS, MAX_UNITS_PER_SLICE, MAX_COMMIT_NODES_PER_SLICE,
  rendererStats, scheduleWork, cancelScheduledWork, bindSchedulerWork,
  emitRenderComplete, type CommitKind,
} from "vaderjs-native/core/scheduler";
import { __bindHookRuntime } from "vaderjs-native/core/hooks";
import { reportError } from "vaderjs-native/core/error-boundary";

// ─── Renderer state ───────────────────────────────────────────────────────
let nextUnitOfWork: Fiber | null = null;
let wipRoot: Fiber | null = null;
let currentRoot: Fiber | null = null;
let deletions: Fiber[] = [];
let wipFiber: Fiber | null = null;
let hookIndex = 0;
let isRendering = false;
let renderGeneration = 0;
let nextFiberIdentity = 1;
let commitInProgress = false;
let accumulatedRenderTime = 0;

// Bind the hooks runtime so hooks.ts can drive our state without circular ESM.
__bindHookRuntime({
  getWipFiber: () => wipFiber,
  getHookIndex: () => hookIndex,
  setHookIndex: (i) => { hookIndex = i; },
  scheduleRender: () => scheduleWork(),
  getCurrentRoot: () => currentRoot,
  getWipRoot: () => wipRoot,
  setWipRoot: (f) => { wipRoot = f; },
  setNextUnitOfWork: (f) => { nextUnitOfWork = f; },
  clearDeletions: () => { deletions = []; },
});

// Bind scheduler work loop.
bindSchedulerWork(performWork);

// ─── Commit ───────────────────────────────────────────────────────────────
let commitStack: Array<{ fiber: Fiber; parent: Node | null }> = [];
let commitKind: CommitKind = "update";

function beginCommit(): void {
  if (!wipRoot) return;
  commitInProgress = true;
  commitKind = currentRoot ? "update" : "mount";
  rendererStats.committedNodes = 0;
  for (let i = 0; i < deletions.length; i++) commitStack.push({ fiber: deletions[i], parent: null });
  if (wipRoot.child) commitStack.push({ fiber: wipRoot.child, parent: wipRoot.dom ?? null });
}

function firstDom(fiber: Fiber): Node | null {
  const stack: Fiber[] = [fiber];
  while (stack.length) {
    const f = stack.pop()!;
    if (f.dom) return f.dom;
    const kids: Fiber[] = [];
    let c = f.child;
    while (c) { kids.push(c); c = c.sibling ?? null; }
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return null;
}

function commitSlice(): void {
  let processed = 0;
  const placementMap = new Map<Node, Node[]>();
  while (commitStack.length && processed < MAX_COMMIT_NODES_PER_SLICE) {
    const item = commitStack.pop()!;
    const fiber = item.fiber;
    processed++;
    rendererStats.committedNodes++;

    if (fiber.effectTag === "DELETION") { commitDeletion(fiber); continue; }

    let domParentFiber = fiber.parent;
    while (domParentFiber && !domParentFiber.dom) domParentFiber = domParentFiber.parent;
    const domParent = domParentFiber?.dom ?? item.parent;

    if (fiber.effectTag === "PLACEMENT" && fiber.dom && domParent) {
      let arr = placementMap.get(domParent);
      if (!arr) { arr = []; placementMap.set(domParent, arr); }
      arr.push(fiber.dom);
      if (fiber.__prevDomProps !== fiber.props) {
        updateDom(fiber.dom, fiber.__prevDomProps ?? {}, fiber.props);
        fiber.__prevDomProps = fiber.props;
      }
    } else if (fiber.effectTag === "UPDATE" && fiber.dom) {
      if (!fiber.__bailed && fiber.__prevDomProps !== fiber.props) {
        updateDom(fiber.dom, fiber.__prevDomProps ?? fiber.alternate?.props ?? {}, fiber.props);
        fiber.__prevDomProps = fiber.props;
      }
    }

    if (fiber.sibling) commitStack.push({ fiber: fiber.sibling, parent: item.parent });
    if (fiber.child && !fiber.__bailed) commitStack.push({ fiber: fiber.child, parent: fiber.dom ?? domParent });
  }

  placementMap.forEach((children, parent) => {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < children.length; i++) frag.appendChild(children[i]);
    parent.appendChild(frag);
  });

  if (commitStack.length) { scheduleWork(); return; }
  finishCommit();
}

function finishCommit(): void {
  if (!wipRoot) return;
  currentRoot = wipRoot;
  wipRoot = null;
  nextUnitOfWork = null;

  const stack: Fiber[] = [];
  if (currentRoot.child) stack.push(currentRoot.child);
  while (stack.length) {
    const fiber = stack.pop()!;
    const child = fiber.child;
    const sibling = fiber.sibling;
    const wasBailed = fiber.__bailed;
    fiber.alternate = undefined;
    fiber.effectTag = undefined;
    fiber._childDirty = false;
    fiber.__bailed = undefined;
    if (child && !wasBailed) stack.push(child);
    if (sibling) stack.push(sibling);
  }

  deletions.length = 0;
  commitStack.length = 0;
  commitInProgress = false;
  isRendering = false;

  const durationMs = accumulatedRenderTime;
  accumulatedRenderTime = 0;
  rendererStats.lastRenderDuration = durationMs;
  rendererStats.pendingUnits = 0;
  rendererStats.pendingDeletions = 0;

  emitRenderComplete({
    durationMs,
    processedUnits: rendererStats.processedUnits,
    committedNodes: rendererStats.committedNodes,
    kind: commitKind,
  });
}

function commitDeletion(fiber: Fiber | null): void {
  if (!fiber) return;
  const stack: Fiber[] = [fiber];
  while (stack.length) {
    const f = stack.pop()!;
    if (f.props?.ref) f.props.ref.current = null;
    if (f.dom?.parentNode) f.dom.parentNode.removeChild(f.dom);
    if (f.child) stack.push(f.child);
    f.alternate = undefined; f.parent = undefined; f.child = undefined; f.sibling = undefined;
    f.hooks = undefined; f.__prevDomProps = undefined;
  }
}

function performWork(): void {
  if (isRendering) return;
  isRendering = true;
  const start = performance.now();
  let units = 0;

  if (commitInProgress) {
    try { commitSlice(); } finally { isRendering = false; }
    accumulatedRenderTime += performance.now() - start;
    if (commitInProgress) scheduleWork();
    return;
  }

  while (nextUnitOfWork && units < MAX_UNITS_PER_SLICE) {
    if (performance.now() - start >= RENDER_BUDGET_MS) break;
    try {
      nextUnitOfWork = performUnitOfWork(nextUnitOfWork);
      units++;
      rendererStats.processedUnits++;
    } catch (error) {
      reportError(error as Error, "Render");
      nextUnitOfWork = null;
    }
  }

  rendererStats.pendingUnits = nextUnitOfWork ? 1 : 0;
  rendererStats.pendingDeletions = deletions.length;
  isRendering = false;

  if (!nextUnitOfWork && wipRoot) beginCommit(), commitSlice();
  else if (nextUnitOfWork || wipRoot) scheduleWork();

  accumulatedRenderTime += performance.now() - start;
}

function performUnitOfWork(fiber: Fiber): Fiber | null {
  if (fiber.type instanceof Function) {
    if (!tryBailout(fiber)) updateFunctionComponent(fiber);
  } else updateHostComponent(fiber);

  if (fiber.child && !fiber.__bailed) return fiber.child;
  let next: Fiber | undefined = fiber;
  while (next) {
    if (next.sibling) return next.sibling;
    next = next.parent;
  }
  return null;
}

function propsEqual(a: any, b: any): boolean {
  const ak = Object.keys(a), bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (k === "children") {
      if ((a.children?.length ?? 0) || (b.children?.length ?? 0)) return false;
      continue;
    }
    if (a[k] !== b[k]) return false;
  }
  return true;
}

function tryBailout(fiber: Fiber): boolean {
  const alt = fiber.alternate;
  if (!alt || !(fiber.type as any).__memo) return false;
  const hooks: any = alt.hooks;
  if (hooks?.dirty || alt._childDirty) return false;
  if (!propsEqual(alt.props, fiber.props)) return false;
  fiber.hooks = alt.hooks;
  if (hooks) hooks.__owner = fiber;
  fiber.child = alt.child;
  for (let c = fiber.child; c; c = c.sibling ?? undefined) c.parent = fiber;
  fiber.__bailed = true;
  return true;
}

function updateFunctionComponent(fiber: Fiber): void {
  wipFiber = fiber;
  hookIndex = 0;
  fiber.hooks = fiber.alternate?.hooks || [];
  (fiber.hooks as any).__owner = fiber;
  (fiber.hooks as any).dirty = false;

  let children: VNode[];
  try {
    const rendered = (fiber.type as Function)(fiber.props);
    children = [];
    const stack: any[] = [rendered];
    while (stack.length) {
      const child = stack.pop();
      if (child == null || typeof child === "boolean") continue;
      if (Array.isArray(child)) { for (let i = child.length - 1; i >= 0; i--) stack.push(child[i]); }
      else if (typeof child === "object") children.push(child as VNode);
    }
  } catch (error) {
    reportError(error as Error, "FunctionComponent");
    children = [];
  }
  reconcileChildren(fiber, children);
}

function updateHostComponent(fiber: Fiber): void {
  if (!fiber.dom) fiber.dom = createDom(fiber);
  reconcileChildren(fiber, fiber.props.children);
}

function reconcileChildren(wipFiber: Fiber, elements: VNode[]): void {
  if (!Array.isArray(elements)) elements = elements ? [elements as any] : [];
  const oldFirst = wipFiber.alternate?.child ?? null;
  const hasExplicitKeys = elements.some((e) => e?.key != null);
  let prevSibling: Fiber | null = null;
  wipFiber.child = undefined;

  if (!hasExplicitKeys) {
    let oldFiber = oldFirst;
    for (let index = 0; index < elements.length; index++) {
      const element = elements[index];
      const matched = oldFiber && oldFiber.key === index ? oldFiber : null;
      const sameType = !!(matched && element && element.type === matched.type);
      let nextFiber: Fiber | null = null;
      if (sameType) {
        nextFiber = {
          type: matched!.type, props: element.props, dom: matched!.dom,
          parent: wipFiber, alternate: matched!, effectTag: "UPDATE", key: index,
          __fiberId: matched!.__fiberId ?? (matched!.__fiberId = nextFiberIdentity++),
          __prevDomProps: matched!.__prevDomProps,
        };
      } else {
        if (oldFiber) { oldFiber.effectTag = "DELETION"; deletions.push(oldFiber); }
        if (element) nextFiber = { type: element.type, props: element.props, parent: wipFiber, effectTag: "PLACEMENT", key: index, __fiberId: nextFiberIdentity++ };
      }
      if (prevSibling) prevSibling.sibling = nextFiber ?? undefined; else wipFiber.child = nextFiber ?? undefined;
      if (nextFiber) prevSibling = nextFiber;
      if (oldFiber) oldFiber = oldFiber.sibling ?? null;
    }
    while (oldFiber) { const r = oldFiber; oldFiber = oldFiber.sibling ?? null; r.effectTag = "DELETION"; deletions.push(r); }
    if (prevSibling) prevSibling.sibling = undefined;
    return;
  }

  const existingFibers = new Map<string | number, Fiber>();
  let oldFiber = oldFirst;
  let oldIndex = 0;
  while (oldFiber) {
    existingFibers.set(oldFiber.key ?? oldIndex, oldFiber);
    oldFiber.__oldIndex = oldIndex;
    oldFiber = oldFiber.sibling ?? null;
    oldIndex++;
  }

  let lastPlacedIndex = 0;
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    const key = element?.key ?? index;
    const matched = existingFibers.get(key);
    const sameType = !!(matched && element && element.type === matched.type);
    let nextFiber: Fiber | null = null;

    if (sameType) {
      const oldIdx = matched!.__oldIndex ?? index;
      if (oldIdx < lastPlacedIndex) {
        nextFiber = { type: matched!.type, props: element.props, dom: matched!.dom, parent: wipFiber, alternate: matched!, effectTag: "PLACEMENT", key,
                      __fiberId: matched!.__fiberId ?? (matched!.__fiberId = nextFiberIdentity++), __prevDomProps: matched!.__prevDomProps };
      } else {
        nextFiber = { type: matched!.type, props: element.props, dom: matched!.dom, parent: wipFiber, alternate: matched!, effectTag: "UPDATE", key,
                      __fiberId: matched!.__fiberId ?? (matched!.__fiberId = nextFiberIdentity++), __prevDomProps: matched!.__prevDomProps };
        lastPlacedIndex = oldIdx;
      }
      existingFibers.delete(key);
    } else {
      if (matched) { matched.effectTag = "DELETION"; deletions.push(matched); existingFibers.delete(key); }
      if (element) nextFiber = { type: element.type, props: element.props, parent: wipFiber, effectTag: "PLACEMENT", key, __fiberId: nextFiberIdentity++ };
    }
    if (prevSibling) prevSibling.sibling = nextFiber ?? undefined; else wipFiber.child = nextFiber ?? undefined;
    if (nextFiber) prevSibling = nextFiber;
  }
  existingFibers.forEach((f) => { f.effectTag = "DELETION"; deletions.push(f); });
  if (prevSibling) prevSibling.sibling = undefined;
}

// ─── Public API ───────────────────────────────────────────────────────────
/**
 * Mounts (or updates) a virtual tree into a DOM container.
 *
 * @example
 * render(<App />, document.getElementById("root")!);
 */
export function render(element: VNode, container: Node): void {
  if (!container) throw new Error("Vader.render requires a valid container.");
  if (!currentRoot || currentRoot.dom !== container) {
    while (container.firstChild) container.removeChild(container.firstChild);
  }
  renderGeneration++;
  rendererStats.generation = renderGeneration;
  cancelScheduledWork();
  commitStack.length = 0;
  commitInProgress = false;
  isRendering = false;
  wipRoot = {
    dom: container,
    props: { children: [element] },
    alternate: currentRoot && currentRoot.dom === container ? currentRoot : undefined,
  };
  deletions = [];
  nextUnitOfWork = wipRoot;
  scheduleWork();
}

/**
 * Schedules a re-render of the entire tree, e.g. after external state changes
 * not tracked by hooks.
 */
export function update(): void {
  if (!currentRoot) return;
  if (!wipRoot) {
    wipRoot = { dom: currentRoot.dom, props: currentRoot.props, alternate: currentRoot };
    deletions = [];
    nextUnitOfWork = wipRoot;
  }
  scheduleWork();
}

/** DevTools inspection namespace. */
export const DevTools = {
  /** Returns a snapshot of the renderer's performance counters. */
  getRendererStats: () => ({ ...rendererStats }),
  /** Returns a flat array describing the current component tree. */
  getComponentTree: (): any[] => {
    const tree: any[] = [];
    const traverse = (f: Fiber | null, depth: number = 0) => {
      if (!f) return;
      tree.push({ depth, type: typeof f.type === "function" ? f.type.name : f.type, props: f.props, key: f.key });
      traverse(f.child ?? null, depth + 1);
      traverse(f.sibling ?? null, depth);
    };
    traverse(currentRoot);
    return tree;
  },
};