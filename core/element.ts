import { useEffect, useState, useRef } from "vaderjs-native";

/** A virtual DOM node produced by `createElement` / JSX. */
export interface VNode {
  /** Tag name (`"div"`), component function, or `"TEXT_ELEMENT"`. */
  type: string | Function;
  /** Element properties, including `children`. */
  props: { children: VNode[]; [key: string]: any; ref?: { current: any } };
  /** Optional reconciliation key. */
  key?: string | number | null;
}


export function lazy<T = any>(
  loader: () => Promise<{ default: T } | T>
): (props: any) => VNode | null {
  return function LazyComponent(props: any) {
    const [Component, setComponent] = useState<any>(null);

    useEffect(() => {
      let active = true;
      loader().then((mod: any) => {
        if (!active) return;
        setComponent(() => mod.default || mod);
      });
      return () => { active = false; };
    }, []);

    if (!Component) {
      return createElement("div", { 
        style: { padding: "40px", textAlign: "center", opacity: 0.5 } 
      }, "Loading...");
    }

    return createElement(Component, props);
  };
}
/**
 * Creates a virtual DOM node — the runtime equivalent of JSX.
 *
 * @param type     - HTML tag (`"div"`), or a component function.
 * @param props    - Element properties; may include `key` and `ref`.
 * @param children - Child nodes (strings, numbers, VNodes, or nested arrays).
 * @returns A `VNode` ready to be rendered.
 *
 * @example
 * createElement("button", { onClick: save }, "Save");
 */
export function createElement(type: string | Function, props?: object, ...children: any[]): VNode {
  return {
    type,
    props: {
      ...props,
      children: children
        .flat()
        .filter((c) => c != null && typeof c !== "boolean")
        .map((c) => (typeof c === "object" ? c : createTextElement(c))),
    },
    key: (props as any)?.key ?? null,
  };
}

/** Internal: wraps a primitive as a text VNode. */
export function createTextElement(text: string): VNode {
  return { type: "TEXT_ELEMENT", props: { nodeValue: text, children: [] } };
}

/**
 * Fragment component — groups children without adding a wrapper DOM node.
 *
 * @example
 * <Fragment><Header /><Body /></Fragment>;
 */
export function Fragment({ children }: { children: VNode | VNode[] }): VNode | null {
  if (Array.isArray(children)) return children as unknown as VNode;
  return children;
}

/**
 * Wraps a function component so the reconciler may bail out of re-rendering
 * it when props are shallow-equal and no internal state changed.
 *
 * @example
 * const Expensive = component(({ data }) => <Chart data={data} />);
 */
export function component<P extends object>(fn: (props: P) => VNode): (props: P) => VNode {
  (fn as any).__memo = true;
  return fn;
}

/** Value components commonly used inside `<Switch>`. */
export function Switch({ children }: { children?: VNode | VNode[] }): VNode | null {
  if (!children) return null;
  const arr = Array.isArray(children) ? children : [children];
  const match = arr.find((c) => c && c.props?.when);
  if (match) return match;
  return arr.find((c) => c && c.props?.default) || null;
}

export function Match({ when, children }: { when: boolean; children?: VNode | VNode[] }): VNode | null {
  if (!when || !children) return null;
  const arr = Array.isArray(children) ? children : [children];
  return arr.length === 1 ? arr[0] : (arr as unknown as VNode);
}

export function Show({ when, children }: { when: boolean; children?: VNode | VNode[] }): VNode | null {
  if (!when || !children) return null;
  const arr = Array.isArray(children) ? children : [children];
  return arr.length === 1 ? arr[0] : (arr as unknown as VNode);
}

type RenderFn<T> = (item: T, index: number) => VNode | VNode[] | null;

/**
 * List-rendering helper. Renders each item from `each` using the provided
 * render function. Returns `null` for empty arrays.
 *
 * @example
 * <For each={users}>{user => <UserCard user={user} />}</For>;
 */
export function For<T>(props: { each?: readonly T[] | null; children?: RenderFn<T> | RenderFn<T>[] }): VNode | null {
  const list = props.each;
  if (!list || list.length === 0) return null;
  let renderFn: RenderFn<T> | null = null;
  if (props.children) {
    if (Array.isArray(props.children)) {
      for (const c of props.children) if (typeof c === "function") { renderFn = c as RenderFn<T>; break; }
    } else if (typeof props.children === "function") renderFn = props.children;
  }
  if (!renderFn) { console.warn("For component requires a function as children"); return null; }
  const flatItems: VNode[] = [];
  for (let i = 0; i < list.length; i++) {
    try {
      const r = renderFn(list[i], i);
      if (r == null) continue;
      if (Array.isArray(r)) for (const sub of r) if (sub != null) flatItems.push(sub);
      else flatItems.push(r);
    } catch (e) { console.error("Error rendering item in For loop:", e); }
  }
  if (flatItems.length === 0) return null;
  return flatItems as unknown as VNode;
}

export function WindowList<T>(props: {
  items: readonly T[];
  rowHeight: number;
  height: number;
  renderRow: (item: T, index: number) => VNode;
}): VNode {
  const { items, rowHeight, height, renderRow } = props;
  const [scrollTop, setScrollTop] = useState(0);
  
  // Create a ref to attach directly to the scroll container
  const containerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    // Attach native scroll listener (passive: true means it won't block the main thread)
    const onScroll = () => setScrollTop(el.scrollTop);
    el.addEventListener("scroll", onScroll, { passive: true });
    
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const overscan = 5;
  const startIndex = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const endIndex = Math.min(
    items.length,
    Math.ceil((scrollTop + height) / rowHeight) + overscan
  );

  const visibleItems = [];
  for (let i = startIndex; i < endIndex; i++) {
    visibleItems.push(renderRow(items[i], i));
  }

  return createElement(
    "div",
    {
      ref: containerRef, // <--- Attach ref here
      style: {
        height: `${height}px`,
        overflowY: "auto",
        position: "relative",
        contain: "strict",
        // add a border just so you can see the scroll container
        border: "1px solid #444", 
      },
      // REMOVED the onScroll prop entirely
    },
    createElement(
      "div",
      {
        style: {
          height: `${items.length * rowHeight}px`, // 50,000 * 40px = 2,000,000px tall!
          position: "relative",
        },
      },
      createElement(
        "div",
        {
          style: {
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            transform: `translateY(${startIndex * rowHeight}px)`,
          },
        },
        visibleItems
      )
    )
  );
}