/**
 * Native/platform chunk (lazy-loaded).
 * Platform detection, App window controls, permission hook.
 */

/** Detects the current runtime platform. */
export function platform(): "windows" | "android" | "linux" | "web" {
  if (typeof window !== "undefined" && (window as any).__VADER_NATIVE_PLATFORM__ === "linux") return "linux";
  if (typeof window !== "undefined" && (window as any).chrome?.webview) return "windows";
  if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)) return "android";
  return "web";
}

async function callLinuxNative(name: string, ...args: unknown[]): Promise<any> {
  const binding = (window as any)[name];
  if (typeof binding !== "function") throw new Error(`Linux native binding "${name}" is unavailable.`);
  const result = await binding(...args);
  if (result && typeof result === "object" && result.error) throw new Error(result.error);
  return result;
}

/** Window/app control API. */
export const App = {
  _send(command: string, payload: Record<string, any> = {}): Promise<any> {
    if (platform() === "linux") {
      switch (command) {
        case "setWindowSize": return callLinuxNative("__vaderLinuxSetWindowSize", String(payload.width), String(payload.height));
        case "closeApp": return callLinuxNative("__vaderLinuxCloseApp");
        case "openExternal": return callLinuxNative("__vaderLinuxOpenExternal", String(payload.url || ""));
        case "showInFolder": return callLinuxNative("__vaderLinuxShowInFolder", String(payload.path || ""));
        default: return Promise.reject(new Error(`Unsupported Linux app command "${command}".`));
      }
    }
    const id = Math.random().toString(36).substring(2, 9);
    const message = { id, command, ...payload };
    return new Promise((resolve, reject) => {
      const handler = (event: any) => {
        if (event.data.id === id) {
          window.removeEventListener("message", handler);
          if (event.data.error) reject(event.data.error); else resolve(event.data.data);
        }
      };
      (window as any).chrome.webview.addEventListener("message", handler);
      (window as any).chrome.webview.postMessage(message);
    });
  },
  resize(w: number, h: number): Promise<any> { return App._send("setWindowSize", { width: w, height: h }); },
  close(): Promise<any> { return App._send("closeApp"); },
  openLink(url: string): Promise<any> { return App._send("openExternal", { url }); },
  revealInExplorer(path: string): Promise<any> { return App._send("showInFolder", { path }); },
  openInBrowser(url: string): Promise<any> | void {
    if (platform() === "linux") return callLinuxNative("__vaderLinuxOpenExternal", url);
    (window as any).chrome.webview.postMessage({ id: "req_" + Date.now(), command: "openExternal", url });
  },
};

type PermissionName = "storage" | "internet" | "camera" | "microphone" | "notifications";
let permissionResolver: ((granted: boolean) => void) | null = null;

(window as any).onNativePermissionResult = function (granted: boolean) {
  if (permissionResolver) { permissionResolver(granted); permissionResolver = null; }
};

/** Hook for requesting/checking runtime permissions. */
export function usePermission() {
  const isAndroid = typeof window !== "undefined" && (window as any).Android?.requestPermission;
  function request(name: PermissionName): Promise<boolean> {
    if (isAndroid) return new Promise<boolean>((resolve) => {
      permissionResolver = resolve;
      (window as any).Android.requestPermission(name);
    });
    return Promise.resolve(true);
  }
  function has(name: PermissionName): Promise<boolean> {
    if (isAndroid && (window as any).Android.hasPermission) return Promise.resolve((window as any).Android.hasPermission(name));
    return Promise.resolve(true);
  }
  return {
    request, has,
    storage: () => request("storage"),
    camera: () => request("camera"),
    microphone: () => request("microphone"),
    notifications: () => request("notifications"),
    internet: () => request("internet"),
  };
}