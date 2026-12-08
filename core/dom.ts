import type { VNode } from "vaderjs-native/core/element";

export interface Fiber {
  type?: string | Function;
  dom?: Node;
  props: { children: VNode[]; [key: string]: any; ref?: { current: any } };
  parent?: Fiber; child?: Fiber; sibling?: Fiber; alternate?: Fiber;
  effectTag?: "PLACEMENT" | "UPDATE" | "DELETION";
  hooks?: any[];
  key?: string | number | null;
  __fiberId?: number;
  __prevDomProps?: Record<string, any>;
  __bailed?: boolean;
  _childDirty?: boolean;
  __oldIndex?: number;
}

export function isEvent(key: string): boolean { return key.startsWith("on"); }
export function isProperty(key: string): boolean { return key !== "children" && !isEvent(key); }

function isSvgElement(fiber: Fiber): boolean {
  if (fiber.type === "svg") return true;
  let p = fiber.parent;
  while (p) { if (p.type === "svg") return true; p = p.parent; }
  return false;
}

/** Creates the real DOM node for a host fiber. */
export function createDom(fiber: Fiber): Node {
  let dom: Node;
  if (fiber.type === "TEXT_ELEMENT") dom = document.createTextNode(fiber.props.nodeValue ?? "");
  else {
    const isSvg = isSvgElement(fiber);
    dom = isSvg
      ? document.createElementNS("http://www.w3.org/2000/svg", fiber.type as string)
      : document.createElement(fiber.type as string);
  }
  if (fiber.props.ref) fiber.props.ref.current = null;
  updateDom(dom, {}, fiber.props);
  if (fiber.props.ref) fiber.props.ref.current = dom;
  fiber.__prevDomProps = fiber.props;
  return dom;
}

/**
 * Single-pass DOM diff. Applies property, style, event, and ref changes
 * between `prevProps` and `nextProps` to a single DOM node.
 */
 /**
 * Single-pass DOM diff. Applies property, style, event, and ref changes
 * between `prevProps` and `nextProps` to a single DOM node.
 */
export function updateDom(dom: Node, prevProps: any, nextProps: any): void {
  prevProps = prevProps || {};
  nextProps = nextProps || {};

  // 1. Text node handling
  if (dom.nodeType === 3) {
    const nextText = nextProps.nodeValue ?? "";
    if ((dom as Text).nodeValue !== String(nextText)) {
      (dom as Text).nodeValue = String(nextText);
    }
    return;
  }

  // 2. Early exit if same object reference
  if (prevProps === nextProps) return;

  const el = dom as Element;
  const isSvg = el.nodeType === 1 && (el as Element).namespaceURI === "http://www.w3.org/2000/svg";

  // 3. Ref handling
  if (prevProps.ref !== nextProps.ref) {
    if (prevProps.ref) prevProps.ref.current = null;
    if (nextProps.ref) nextProps.ref.current = dom;
  }

  const prevKeys = Object.keys(prevProps);
  const nextKeys = Object.keys(nextProps);

  // 4. Process previous keys (removals & updates)
  for (let i = 0; i < prevKeys.length; i++) {
    const key = prevKeys[i];
    if (key === "children" || key === "ref") continue;
    
    const prevV = prevProps[key];
    const nextV = nextProps[key];
    if (prevV === nextV) continue;

    // Event handling: remove old listener, add new
    if (isEvent(key)) {
      const ev = key.toLowerCase().substring(2);
      if (typeof prevV === "function") {
        el.removeEventListener(ev, prevV);
      }
      if (typeof nextV === "function") {
        el.addEventListener(ev, nextV);
      }
      continue;
    }

    // Removals (key exists in prevProps but not in nextProps)
    if (!(key in nextProps)) {
      if (key === "className" || key === "class") el.removeAttribute("class");
      else if (key === "style") (dom as HTMLElement).style.cssText = "";
      else if (isSvg) el.removeAttribute(key);
      else (dom as any)[key] = "";
      continue;
    }

    // Updates (key exists in both, but values differ)
    if (key === "style") {
      const s = nextV;
      const target = (dom as HTMLElement).style;
      if (typeof s === "string") {
        target.cssText = s;
      } else if (s && typeof s === "object") {
        const prev = prevV && typeof prevV === "object" ? prevV : {};
        for (const sk in s) {
          if (s[sk] !== prev[sk]) (target as any)[sk] = s[sk];
        }
        for (const sk in prev) {
          if (!(sk in s)) (target as any)[sk] = "";
        }
      }
    } else if (key === "className" || key === "class") {
      el.setAttribute("class", nextV);
    } else if (isSvg) {
      el.setAttribute(key, nextV);
    } else {
      (dom as any)[key] = nextV;
    }
  }

  // 5. Process new keys (additions)
  for (let i = 0; i < nextKeys.length; i++) {
    const key = nextKeys[i];
    if (key === "children" || key === "ref" || key in prevProps) continue;
    
    const nextV = nextProps[key];

    // New Event
    if (isEvent(key)) {
      const ev = key.toLowerCase().substring(2);
      if (typeof nextV === "function") {
        el.addEventListener(ev, nextV);
      }
      continue;
    }

    // New Property
    if (key === "style") {
      const s = nextV;
      const target = (dom as HTMLElement).style;
      if (typeof s === "string") target.cssText = s;
      else if (s && typeof s === "object") {
        for (const sk in s) (target as any)[sk] = s[sk];
      }
    } else if (key === "className" || key === "class") {
      el.setAttribute("class", nextV);
    } else if (isSvg) {
      el.setAttribute(key, nextV);
    } else {
      (dom as any)[key] = nextV;
    }
  }
}