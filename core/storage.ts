/**
 * Storage chunk (lazy-loaded).
 * Filesystem abstraction, secure key/value store, and localStorage hook.
 */

const isWebView = typeof window !== "undefined" &&
  typeof (window as any).chrome?.webview?.postMessage === "function";

async function callLinuxNative(name: string, ...args: unknown[]): Promise<any> {
  const binding = (window as any)[name];
  if (typeof binding !== "function") throw new Error(`Linux native binding "${name}" is unavailable.`);
  const result = await binding(...args);
  if (result && typeof result === "object" && result.error) throw new Error(result.error);
  return result;
}
export function platform(): "windows" | "android" | "linux" | "web" {
  if (typeof window !== "undefined" && (window as any).__VADER_NATIVE_PLATFORM__ === "linux") return "linux";
  if (typeof window !== "undefined" && (window as any).chrome && (window as any).chrome.webview) return "windows";
  if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)) return "android";
  return "web";
}
function linuxPlatform(): boolean {
  return typeof window !== "undefined" && (window as any).__VADER_NATIVE_PLATFORM__ === "linux";
}

export interface SecureStore {
  set(k: string, v: any): Promise<any>;
  get(k: string): Promise<any>;
  delete(k: string): Promise<any>;
  clear(): Promise<any>;
  getAll(): Promise<any>;
  isAvailable(): Promise<any>;
}

function createBrowserSecureStore(): SecureStore {
  const prefix = "__vader_secure__";
  console.warn("[Vader.js] Using localStorage fallback for secure storage. Not for production.");
  return {
    async set(k, v) { localStorage.setItem(prefix + k, JSON.stringify(v)); return true; },
    async get(k) { const r = localStorage.getItem(prefix + k); return r ? JSON.parse(r) : null; },
    async delete(k) { localStorage.removeItem(prefix + k); return true; },
    async clear() { Object.keys(localStorage).filter((x) => x.startsWith(prefix)).forEach((x) => localStorage.removeItem(x)); return true; },
    async getAll() {
      const out: any = {};
      for (const k of Object.keys(localStorage)) if (k.startsWith(prefix)) out[k.replace(prefix, "")] = JSON.parse(localStorage.getItem(k) as string);
      return out;
    },
    async isAvailable() { return true; },
  };
}

function createAndroidSecureStore(): SecureStore {
  return {
    async set(k, v) { try { const r = (window as any).Android.secureStoreSet(k, JSON.stringify(v)); return r === true || r === "true"; } catch { return false; } },
    async get(k) { try { const r = (window as any).Android.secureStoreGet(k); return r ? JSON.parse(r) : null; } catch { return null; } },
    async delete(k) { try { const r = (window as any).Android.secureStoreDelete(k); return r === true || r === "true"; } catch { return false; } },
    async clear() { try { const r = (window as any).Android.secureStoreClear(); return r === true || r === "true"; } catch { return false; } },
    async getAll() { try { const r = (window as any).Android.secureStoreGetAll(); return r ? JSON.parse(r) : {}; } catch { return {}; } },
    async isAvailable() { return typeof (window as any).Android?.secureStoreSet === "function"; },
  };
}

function createLinuxSecureStore(): SecureStore {
  const send = (subcommand: string, key?: string, value?: any) => {
    const req: any = { subcommand };
    if (key !== undefined) req.key = key;
    if (value !== undefined) req.value = value;
    return callLinuxNative("__vaderLinuxSecureStore", JSON.stringify(req));
  };
  return {
    set: (k, v) => send("set", k, v),
    get: (k) => send("get", k),
    delete: (k) => send("delete", k),
    clear: () => send("clear"),
    getAll: () => send("getAll"),
    isAvailable: () => send("isAvailable"),
  };
}

/** Platform-aware secure key/value store. */
export const secureStore: SecureStore = (() => {
  if (typeof window === "undefined") return createBrowserSecureStore();
  if (linuxPlatform()) return createLinuxSecureStore();
  if ((window as any).Android?.secureStoreSet) return createAndroidSecureStore();
  return createBrowserSecureStore();
})();

/** Cross-platform filesystem API. */
export interface FS {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<boolean>;
  deleteFile(path: string): Promise<boolean>;
  listDir(path: string): Promise<string[]>;
}

const pendingRequests = new Map<string, (data: any) => void>();
if (typeof window !== "undefined" && (window as any).chrome?.webview) {
  (window as any).chrome.webview.addEventListener("message", (event: any) => {
    const { id, data, error } = event.data;
    if (pendingRequests.has(id)) {
      if (error) { console.error(`Native bridge error for request ${id}:`, error); pendingRequests.get(id)!(null); }
      else pendingRequests.get(id)!(data);
      pendingRequests.delete(id);
    }
  });
}

function callPostMessage(command: string, args: any): Promise<any> {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).substring(2, 9);
    pendingRequests.set(id, resolve);
    (window as any).chrome.webview.postMessage({ id, command, ...args });
  });
}

function toRelativePath(path: string): string {
  if (!path.startsWith("/") && !/^[a-zA-Z]:/.test(path)) return path;
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1];
}

export const FS: FS = {
  async writeFile(path, content) {
    try {
      if (linuxPlatform()) return await callLinuxNative("__vaderLinuxWriteFile", path, content);
      if (isWebView) return await callPostMessage("writeFile", { path: toRelativePath(path), content });
      if ((window as any).Android) { const r = (window as any).Android.writeFile(path, content); return r === true || r === "true"; }
      localStorage.setItem(path, content);
      return true;
    } catch (e) { console.error("FS.writeFile error:", e); return false; }
  },
  async readFile(path) {
    if (linuxPlatform()) return await callLinuxNative("__vaderLinuxReadFile", path);
    if (isWebView) { const r = await callPostMessage("readFile", { path: toRelativePath(path) }); return r === "FILE_NOT_FOUND" ? "" : r; }
    if ((window as any).Android) {
      const r = (window as any).Android.readFile(path);
      return typeof r === "string" ? r : "";
    }
    return "";
  },
  async deleteFile(path) {
    try {
      if (linuxPlatform()) return await callLinuxNative("__vaderLinuxDeleteFile", path);
      if (isWebView) return await callPostMessage("deleteFile", { path: toRelativePath(path) });
      if ((window as any).Android) {
        if (typeof (window as any).Android.deleteFile === "function") {
          const r = (window as any).Android.deleteFile(path);
          return r === true || r === "true";
        }
        return await FS.writeFile(path, "");
      }
      localStorage.removeItem(path);
    } catch (e) { console.error("FS.deleteFile error:", e); return false; }
    return false;
  },
  async listDir(path = "") {
    try {
      if (linuxPlatform()) return await callLinuxNative("__vaderLinuxListDir", path);
      if (isWebView) { const r = await callPostMessage("listDir", { path: toRelativePath(path) }); return Array.isArray(r) ? r : []; }
      if ((window as any).Android?.listFiles) {
        const r = (window as any).Android.listFiles(path);
        try { const parsed = typeof r === "string" ? JSON.parse(r) : r; return Array.isArray(parsed) ? parsed : []; }
        catch { return r ? [r] : []; }
      }
      return Object.keys(localStorage);
    } catch (e) { console.error("FS.listDir error:", e); return []; }
  },
};

/**
 * `useState` variant that persists to `localStorage`.
 *
 * @example
 * const [theme, setTheme] = useLocalStorage("theme", "light");
 */
export function useLocalStorage<T>(key: string, initialValue: T): [T, (value: T) => void] {
  // Avoid importing core hooks into this chunk — accept them at call time.
  // The consumer passes a `useState` implementation in via bindHooks().
  throw new Error("useLocalStorage requires hook bindings; import it from the main entry instead.");
}