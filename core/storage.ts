
/**
 * Storage chunk (lazy-loaded).
 * Filesystem abstraction, secure key/value store, and localStorage hook.
 */

const isWebView =
  typeof window !== "undefined" &&
  typeof (window as any).chrome?.webview?.postMessage === "function";

function isIOSNative(): boolean {
  return (
    typeof window !== "undefined" &&
    (
      (window as any).__VADER_NATIVE_PLATFORM__ === "ios" ||
      typeof (window as any).nativeCall === "function"
    )
  );
}

async function callIOSNative(
  command: string,
  args: Record<string, unknown> = {}
): Promise<any> {
  if (typeof window === "undefined") {
    throw new Error("iOS native bridge is unavailable outside the browser.");
  }

  const nativeCall = (window as any).nativeCall;

  if (typeof nativeCall !== "function") {
    throw new Error("iOS native bridge is unavailable.");
  }

  const response = await nativeCall(command, args);

  if (!response || typeof response !== "object") {
    throw new Error(`Invalid response from iOS native command "${command}".`);
  }

  if (response.ok !== true) {
    const code = response.error?.code ?? "NATIVE_ERROR";
    const message = response.error?.message ?? "Unknown native bridge error.";

    const error = new Error(`[${code}] ${message}`) as Error & {
      code?: string;
    };

    error.code = code;
    throw error;
  }

  return response.data;
}

async function callLinuxNative(
  name: string,
  ...args: unknown[]
): Promise<any> {
  const binding = (window as any)[name];

  if (typeof binding !== "function") {
    throw new Error(`Linux native binding "${name}" is unavailable.`);
  }

  const result = await binding(...args);

  if (result && typeof result === "object" && result.error) {
    throw new Error(result.error);
  }

  return result;
}

export function platform():
  "windows" | "android" | "linux" | "ios" | "web" {

  if (typeof window !== "undefined") {
    const nativePlatform = (window as any).__VADER_NATIVE_PLATFORM__;

    if (nativePlatform === "ios" || isIOSNative()) return "ios";
    if (nativePlatform === "linux") return "linux";

    if (
      (window as any).chrome?.webview
    ) {
      return "windows";
    }
  }

  if (
    typeof navigator !== "undefined" &&
    /Android/i.test(navigator.userAgent)
  ) {
    return "android";
  }

  return "web";
}

function linuxPlatform(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as any).__VADER_NATIVE_PLATFORM__ === "linux"
  );
}

// MARK: - Secure Storage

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

  console.warn(
    "[Vader.js] Using localStorage fallback for secure storage. Not for production."
  );

  return {
    async set(k, v) {
      localStorage.setItem(prefix + k, JSON.stringify(v));
      return true;
    },

    async get(k) {
      const result = localStorage.getItem(prefix + k);
      return result === null ? null : JSON.parse(result);
    },

    async delete(k) {
      localStorage.removeItem(prefix + k);
      return true;
    },

    async clear() {
      Object.keys(localStorage)
        .filter((key) => key.startsWith(prefix))
        .forEach((key) => localStorage.removeItem(key));

      return true;
    },

    async getAll() {
      const output: any = {};

      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(prefix)) {
          const value = localStorage.getItem(key);

          if (value !== null) {
            output[key.slice(prefix.length)] = JSON.parse(value);
          }
        }
      }

      return output;
    },

    async isAvailable() {
      return true;
    },
  };
}

function createIOSSecureStore(): SecureStore {
  return {
    async set(key, value) {
      return await callIOSNative("secureStore.set", {
        key,
        value,
      });
    },

    async get(key) {
      return await callIOSNative("secureStore.get", {
        key,
      });
    },

    async delete(key) {
      return await callIOSNative("secureStore.delete", {
        key,
      });
    },

    async clear() {
      return await callIOSNative("secureStore.clear");
    },

    async getAll() {
      return await callIOSNative("secureStore.getAll");
    },

    async isAvailable() {
      return await callIOSNative("secureStore.isAvailable");
    },
  };
}

function createAndroidSecureStore(): SecureStore {
  return {
    async set(k, v) {
      try {
        const r = (window as any).Android.secureStoreSet(
          k,
          JSON.stringify(v)
        );

        return r === true || r === "true";
      } catch {
        return false;
      }
    },

    async get(k) {
      try {
        const r = (window as any).Android.secureStoreGet(k);
        return r ? JSON.parse(r) : null;
      } catch {
        return null;
      }
    },

    async delete(k) {
      try {
        const r = (window as any).Android.secureStoreDelete(k);
        return r === true || r === "true";
      } catch {
        return false;
      }
    },

    async clear() {
      try {
        const r = (window as any).Android.secureStoreClear();
        return r === true || r === "true";
      } catch {
        return false;
      }
    },

    async getAll() {
      try {
        const r = (window as any).Android.secureStoreGetAll();
        return r ? JSON.parse(r) : {};
      } catch {
        return {};
      }
    },

    async isAvailable() {
      return typeof (window as any).Android?.secureStoreSet === "function";
    },
  };
}

function createLinuxSecureStore(): SecureStore {
  const send = (
    subcommand: string,
    key?: string,
    value?: any
  ) => {
    const request: any = { subcommand };

    if (key !== undefined) request.key = key;
    if (value !== undefined) request.value = value;

    return callLinuxNative(
      "__vaderLinuxSecureStore",
      JSON.stringify(request)
    );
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
  if (typeof window === "undefined") {
    return createBrowserSecureStore();
  }

  if (isIOSNative()) {
    return createIOSSecureStore();
  }

  if (linuxPlatform()) {
    return createLinuxSecureStore();
  }

  if ((window as any).Android?.secureStoreSet) {
    return createAndroidSecureStore();
  }

  return createBrowserSecureStore();
})();

// MARK: - Filesystem

export interface FS {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<boolean>;
  deleteFile(path: string): Promise<boolean>;
  listDir(path: string): Promise<string[]>;
}

const pendingRequests = new Map<string, (data: any) => void>();

if (
  typeof window !== "undefined" &&
  (window as any).chrome?.webview
) {
  (window as any).chrome.webview.addEventListener(
    "message",
    (event: any) => {
      const { id, data, error } = event.data;

      if (pendingRequests.has(id)) {
        if (error) {
          console.error(
            `Native bridge error for request ${id}:`,
            error
          );

          pendingRequests.get(id)!(null);
        } else {
          pendingRequests.get(id)!(data);
        }

        pendingRequests.delete(id);
      }
    }
  );
}

function callPostMessage(
  command: string,
  args: any
): Promise<any> {
  return new Promise((resolve) => {
    const id = Math.random().toString(36).substring(2, 9);

    pendingRequests.set(id, resolve);

    (window as any).chrome.webview.postMessage({
      id,
      command,
      ...args,
    });
  });
}

function toRelativePath(path: string): string {
  if (
    !path.startsWith("/") &&
    !/^[a-zA-Z]:/.test(path)
  ) {
    return path;
  }

  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1];
}

export const FS: FS = {

  async writeFile(path, content) {
    try {
      if (isIOSNative()) {
        return await callIOSNative("fs.writeFile", {
          path,
          content,
        });
      }

      if (linuxPlatform()) {
        return await callLinuxNative(
          "__vaderLinuxWriteFile",
          path,
          content
        );
      }

      if (isWebView) {
        return await callPostMessage("writeFile", {
          path: toRelativePath(path),
          content,
        });
      }

      if ((window as any).Android) {
        const r = (window as any).Android.writeFile(
          path,
          content
        );

        return r === true || r === "true";
      }

      localStorage.setItem(path, content);
      return true;

    } catch (e) {
      console.error("FS.writeFile error:", e);
      return false;
    }
  },

  async readFile(path) {
    try {
      if (isIOSNative()) {
        const result = await callIOSNative("fs.readFile", {
          path,
        });

        return typeof result === "string" ? result : "";
      }

      if (linuxPlatform()) {
        return await callLinuxNative(
          "__vaderLinuxReadFile",
          path
        );
      }

      if (isWebView) {
        const result = await callPostMessage("readFile", {
          path: toRelativePath(path),
        });

        return result === "FILE_NOT_FOUND" ? "" : result;
      }

      if ((window as any).Android) {
        const result = (window as any).Android.readFile(path);

        return typeof result === "string" ? result : "";
      }

      return localStorage.getItem(path) ?? "";

    } catch (e) {
      console.error("FS.readFile error:", e);
      return "";
    }
  },

  async deleteFile(path) {
    try {
      if (isIOSNative()) {
        return await callIOSNative("fs.remove", {
          path,
        });
      }

      if (linuxPlatform()) {
        return await callLinuxNative(
          "__vaderLinuxDeleteFile",
          path
        );
      }

      if (isWebView) {
        return await callPostMessage("deleteFile", {
          path: toRelativePath(path),
        });
      }

      if ((window as any).Android) {
        if (
          typeof (window as any).Android.deleteFile === "function"
        ) {
          const r = (window as any).Android.deleteFile(path);

          return r === true || r === "true";
        }

        return await FS.writeFile(path, "");
      }

      localStorage.removeItem(path);
      return true;

    } catch (e) {
      console.error("FS.deleteFile error:", e);
      return false;
    }
  },

  async listDir(path = "") {
    try {
      if (isIOSNative()) {
        const result = await callIOSNative("fs.listDir", {
          path,
        });

        return Array.isArray(result) ? result : [];
      }

      if (linuxPlatform()) {
        return await callLinuxNative(
          "__vaderLinuxListDir",
          path
        );
      }

      if (isWebView) {
        const result = await callPostMessage("listDir", {
          path: toRelativePath(path),
        });

        return Array.isArray(result) ? result : [];
      }

      if ((window as any).Android?.listFiles) {
        const r = (window as any).Android.listFiles(path);

        try {
          const parsed = typeof r === "string" ? JSON.parse(r) : r;
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          return r ? [r] : [];
        }
      }

      return Object.keys(localStorage);

    } catch (e) {
      console.error("FS.listDir error:", e);
      return [];
    }
  },
};

// MARK: - useLocalStorage

/**
 * `useState` variant that persists to `localStorage`.
 *
 * @example
 * const [theme, setTheme] = useLocalStorage("theme", "light");
 */
export function useLocalStorage<T>(
  key: string,
  initialValue: T
): [T, (value: T) => void] {

  // Avoid importing core hooks into this chunk.
  // The consumer passes a useState implementation in via bindHooks().

  throw new Error(
    "useLocalStorage requires hook bindings; import it from the main entry instead."
  );
}
