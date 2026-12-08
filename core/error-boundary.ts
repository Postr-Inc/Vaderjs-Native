import { createElement, type VNode } from "vaderjs-native/core/element";
import { useState, useEffect } from "vaderjs-native/core/hooks";

let isDev = false;
let globalErrorHandler: ((error: Error, componentStack?: string) => void) | null = null;

if (typeof window !== "undefined") {
  isDev =
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.protocol === "http:";
}

export function setDevMode(v: boolean): void { isDev = v; }
export function isDevMode(): boolean { return isDev; }

/**
 * Reports an error to the framework. In dev mode logs to console and forwards
 * to the active handler; in production just logs.
 */
export function reportError(error: Error, componentStack?: string): void {
  if (isDev) {
    console.error("[VaderJS Error]", error);
    if (componentStack) console.error("[VaderJS Component Stack]", componentStack);
    if (globalErrorHandler) globalErrorHandler(error, componentStack);
  } else {
    console.error(error);
  }
}

export function __emitGlobalError(error: Error, componentStack?: string): void {
  globalErrorHandler?.(error, componentStack);
}

/**
 * Top-level error boundary component. Catches render-time errors in its
 * subtree and displays either a custom `fallback` UI or a default panel.
 */
export function ErrorBoundary({ children, fallback, onError }: {
  children: VNode | VNode[];
  fallback?: (error: Error, reset: () => void) => VNode;
  onError?: (error: Error, errorInfo: { componentStack: string }) => void;
}): VNode | null {
  try { return ErrorBoundaryInner({ children, fallback, onError }); }
  catch (error) {
    const errorObj = error instanceof Error ? error : new Error(String(error));
    if (fallback) return fallback(errorObj, () => window.location.reload());
    return createElement("div",
      { style: { padding: "20px", backgroundColor: "#f8d7da", color: "#721c24", border: "1px solid #f5c6cb", borderRadius: "5px" } },
      createElement("h3", {}, "Error Boundary Failed"),
      createElement("pre", { style: { whiteSpace: "pre-wrap" } }, errorObj.toString()));
  }
}

function ErrorBoundaryInner({ children, fallback, onError }: {
  children: VNode | VNode[];
  fallback?: (error: Error, reset: () => void) => VNode;
  onError?: (error: Error, errorInfo: { componentStack: string }) => void;
}): VNode | null {
  const [error, setError] = useState<Error | null>(null);
  const [errorInfo, setErrorInfo] = useState<{ componentStack: string } | null>(null);
  const resetError = () => { setError(null); setErrorInfo(null); };

  useEffect(() => {
    const handleError = (err: Error, componentStack?: string) => {
      setError(err);
      if (componentStack) setErrorInfo({ componentStack });
      if (onError) onError(err, { componentStack: componentStack || "" });
    };
    const previousHandler = globalErrorHandler;
    globalErrorHandler = handleError;
    const onRej = (e: PromiseRejectionEvent) => handleError(e.reason, "Unhandled Promise Rejection");
    const onErr = (e: ErrorEvent) => handleError(e.error, "Uncaught Error");
    window.addEventListener("unhandledrejection", onRej);
    window.addEventListener("error", onErr);
    return () => {
      globalErrorHandler = previousHandler;
      window.removeEventListener("unhandledrejection", onRej);
      window.removeEventListener("error", onErr);
    };
  }, [onError]);

  if (error) {
    if (fallback) return fallback(error, resetError);
    return createElement("div",
      { style: { position: "fixed", inset: "0", backgroundColor: "#1a1a1a", color: "#fff", padding: "20px", fontFamily: "monospace", overflow: "auto", zIndex: 9999, display: "flex", flexDirection: "column" } },
      createElement("h1", { style: { color: "#ff6b6b", marginBottom: "20px", fontSize: "24px" } }, "⚠️ Application Error"),
      createElement("div", { style: { backgroundColor: "#2a2a2a", padding: "15px", borderRadius: "5px", marginBottom: "10px", overflow: "auto" } },
        createElement("pre", { style: { margin: 0, whiteSpace: "pre-wrap" } },
          error.toString() + (error.stack ? "\n\nStack trace:\n" + error.stack : ""))),
      errorInfo && createElement("div", { style: { backgroundColor: "#2a2a2a", padding: "15px", borderRadius: "5px", marginBottom: "10px", overflow: "auto" } },
        createElement("pre", { style: { margin: 0, whiteSpace: "pre-wrap", fontSize: "12px" } }, "Component stack:\n" + errorInfo.componentStack)));
  }
  return children as VNode;
}

/**
 * Hook variant of the error boundary.
 *
 * @example
 * const { error, resetError } = useErrorBoundary();
 */
export function useErrorBoundary(): { error: Error | null; resetError: () => void } {
  const [error, setError] = useState<Error | null>(null);
  useEffect(() => {
    if (globalErrorHandler) {
      const original = globalErrorHandler;
      globalErrorHandler = (err: Error) => { setError(err); original(err); };
      return () => { globalErrorHandler = original; };
    }
  }, []);
  return { error, resetError: () => setError(null) };
}