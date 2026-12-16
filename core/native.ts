
/**
 * Native/platform bridge.
 *
 * Shared Linux + Windows contract:
 *
 * Request:
 * {
 *   id: string;
 *   command: string;
 *   args: Record<string, unknown>;
 * }
 *
 * Success:
 * {
 *   id: string;
 *   ok: true;
 *   data: unknown;
 * }
 *
 * Error:
 * {
 *   id: string;
 *   ok: false;
 *   error: {
 *     code: string;
 *     message: string;
 *   };
 * }
 *
 * Native event:
 * {
 *   type: "native.event";
 *   name: string;
 *   payload: unknown;
 * }
 */

export type NativePlatform = "windows" | "android" | "linux" | "web";

type NativeRequest = {
  id: string;
  command: string;
  args: Record<string, unknown>;
};

type NativeError = {
  code?: string;
  message: string;
};

type NativeResponse<T = unknown> = {
  id: string;
  ok: boolean;
  data?: T;
  error?: NativeError | string;
};

type NativeEvent = {
  type: "native.event";
  name: string;
  payload: unknown;
};

type NativeEventHandler = (payload: unknown) => void;

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

const REQUEST_TIMEOUT = 30_000;

const pendingRequests = new Map<string, PendingRequest>();
const eventHandlers = new Map<string, Set<NativeEventHandler>>();

let eventBridgeInitialized = false;
let requestSequence = 0;

/** Detects the current runtime platform. */
export function platform(): NativePlatform {
  if (typeof window === "undefined") return "web";

  const nativePlatform = (window as any).__VADER_NATIVE_PLATFORM__;

  if (nativePlatform === "linux") return "linux";
  if ((window as any).chrome?.webview) return "windows";

  if (
    typeof navigator !== "undefined" &&
    /Android/i.test(navigator.userAgent)
  ) {
    return "android";
  }

  return "web";
}

function createRequestId(): string {
  requestSequence += 1;

  return [
    "vader",
    Date.now().toString(36),
    requestSequence.toString(36),
    Math.random().toString(36).slice(2, 9),
  ].join("_");
}

function parseNativeResponse<T>(
  raw: unknown,
  expectedId: string,
): T {
  let response: any = raw;

  if (typeof response === "string") {
    try {
      response = JSON.parse(response);
    } catch {
      throw new Error("Native bridge returned invalid JSON.");
    }
  }

  if (!response || typeof response !== "object") {
    throw new Error("Native bridge returned an invalid response.");
  }

  if (response.id !== expectedId) {
    throw new Error("Native bridge response ID did not match the request.");
  }

  if (response.ok !== true) {
    const nativeError = response.error;

    if (typeof nativeError === "string") {
      throw new Error(nativeError);
    }

    throw new Error(
      nativeError?.message || "Native operation failed.",
    );
  }

  return response.data as T;
}

function normalizeNativeError(error: unknown): Error {
  if (error instanceof Error) return error;

  if (typeof error === "string") {
    return new Error(error);
  }

  return new Error("Unknown native bridge error.");
}

/** Handles native-to-JavaScript events on both desktop platforms. */
function handleNativeEvent(event: NativeEvent): void {
  if (!event || event.type !== "native.event") return;
  if (typeof event.name !== "string") return;

  const handlers = eventHandlers.get(event.name);

  if (!handlers) return;

  for (const handler of handlers) {
    try {
      handler(event.payload);
    } catch (error) {
      console.error(
        `[Vader Native] Event handler failed: ${event.name}`,
        error,
      );
    }
  }
}

/** Resolves or rejects a pending Windows WebView2 request. */
function handleNativeResponse(response: NativeResponse): void {
  if (!response || typeof response.id !== "string") return;

  const pending = pendingRequests.get(response.id);

  if (!pending) return;

  clearTimeout(pending.timeout);
  pendingRequests.delete(response.id);

  try {
    pending.resolve(
      parseNativeResponse(response, response.id),
    );
  } catch (error) {
    pending.reject(normalizeNativeError(error));
  }
}

/** Installs the Windows WebView2 message listener once. */
function initializeWindowsBridge(): void {
  if (eventBridgeInitialized || typeof window === "undefined") return;

  const webview = (window as any).chrome?.webview;

  if (!webview) return;

  webview.addEventListener("message", (event: MessageEvent) => {
    let message = event.data;

    if (typeof message === "string") {
      try {
        message = JSON.parse(message);
      } catch {
        console.error("[Vader Native] Invalid WebView2 message.");
        return;
      }
    }

    if (!message || typeof message !== "object") return;

    if (message.type === "native.event") {
      handleNativeEvent(message as NativeEvent);
      return;
    }

    if (typeof message.id === "string") {
      handleNativeResponse(message as NativeResponse);
    }
  });

  eventBridgeInitialized = true;
}

/** Sends a request through the Linux native.dispatch binding. */
async function callLinuxNative<T>(
  request: NativeRequest,
): Promise<T> {
  const binding = (window as any)["native.dispatch"];

  if (typeof binding !== "function") {
    throw new Error(
      'Linux native binding "native.dispatch" is unavailable.',
    );
  }

  const raw = await binding(JSON.stringify(request));

  return parseNativeResponse<T>(raw, request.id);
}

/** Sends a request through Windows WebView2. */
function callWindowsNative<T>(
  request: NativeRequest,
): Promise<T> {
  initializeWindowsBridge();

  const webview = (window as any).chrome?.webview;

  if (!webview) {
    return Promise.reject(
      new Error("Windows WebView2 bridge is unavailable."),
    );
  }

  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      pendingRequests.delete(request.id);

      reject(
        new Error(
          `Native request timed out: ${request.command}`,
        ),
      );
    }, REQUEST_TIMEOUT);

    pendingRequests.set(request.id, {
      resolve,
      reject,
      timeout,
    });

    try {
      webview.postMessage(request);
    } catch (error) {
      clearTimeout(timeout);
      pendingRequests.delete(request.id);
      reject(normalizeNativeError(error));
    }
  });
}

/**
 * Shared native request function.
 * Both desktop platforms receive the same request structure.
 */
export async function nativeRequest<T = unknown>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const currentPlatform = platform();

  if (currentPlatform !== "linux" && currentPlatform !== "windows") {
    throw new Error(
      `Native command "${command}" is unavailable on ${currentPlatform}.`,
    );
  }

  const request: NativeRequest = {
    id: createRequestId(),
    command,
    args,
  };

  if (currentPlatform === "linux") {
    return callLinuxNative<T>(request);
  }

  return callWindowsNative<T>(request);
}

/** Subscribe to a native event. Returns an unsubscribe function. */
export function nativeOn(
  name: string,
  handler: NativeEventHandler,
): () => void {
  if (!eventHandlers.has(name)) {
    eventHandlers.set(name, new Set());
  }

  eventHandlers.get(name)!.add(handler);

  return () => {
    const handlers = eventHandlers.get(name);

    if (!handlers) return;

    handlers.delete(handler);

    if (handlers.size === 0) {
      eventHandlers.delete(name);
    }
  };
}

/** Emit an event through the native event channel. */
export function nativeEmit(
  name: string,
  payload: unknown = null,
): Promise<void> {
  return nativeRequest<void>("events.emit", {
    name,
    payload,
  });
}

/** Window/app control API. */
export const App = {
  /** Generic native command. */
  _send(
    command: string,
    payload: Record<string, unknown> = {},
  ): Promise<any> {
    return nativeRequest(command, payload);
  },

  /** Resize the application window. */
  resize(w: number, h: number): Promise<any> {
    return nativeRequest("window.setSize", { w, h });
  },

  /** Minimize the application window. */
  minimize(): Promise<any> {
    return nativeRequest("window.minimize");
  },

  /** Maximize the application window. */
  maximize(): Promise<any> {
    return nativeRequest("window.maximize");
  },

  /** Restore the application window. */
  unmaximize(): Promise<any> {
    return nativeRequest("window.unmaximize");
  },

  /** Toggle fullscreen. */
  fullscreen(value = true): Promise<any> {
    return nativeRequest("window.fullscreen", { value });
  },

  /** Close the application window. */
  close(): Promise<any> {
    return nativeRequest("window.close");
  },

  /** Center the application window. */
  center(): Promise<any> {
    return nativeRequest("window.center");
  },

  /** Set the application window title. */
  setTitle(title: string): Promise<any> {
    return nativeRequest("window.setTitle", { title });
  },

  /** Open a URL using the operating system's default browser. */
  openLink(url: string): Promise<any> {
    return nativeRequest("shell.openExternal", { url });
  },

  /** Reveal a file or directory in the system file manager. */
  revealInExplorer(path: string): Promise<any> {
    return nativeRequest("shell.showInFolder", { path });
  },

  /** Alias for openLink. */
  openInBrowser(url: string): Promise<any> {
    return this.openLink(url);
  },

  /** Set always-on-top behavior. */
  setAlwaysOnTop(value: boolean): Promise<any> {
    return nativeRequest("window.alwaysOnTop", { value });
  },

  /** Set whether the window can be resized. */
  setResizable(value: boolean): Promise<any> {
    return nativeRequest("window.resizable", { value });
  },

  /** Set the minimum window dimensions. */
  setMinSize(w: number, h: number): Promise<any> {
    return nativeRequest("window.minSize", { w, h });
  },
};

/* -------------------------------------------------------------------------- */
/* Android permissions                                                        */
/* -------------------------------------------------------------------------- */

export type PermissionName =
  | "storage"
  | "internet"
  | "camera"
  | "microphone"
  | "notifications";

type PermissionResolver = {
  resolve: (granted: boolean) => void;
  timeout: ReturnType<typeof setTimeout>;
};

const permissionQueue: PermissionResolver[] = [];
let activePermission: PermissionResolver | null = null;

function processPermissionQueue(): void {
  if (activePermission || permissionQueue.length === 0) return;

  const next = permissionQueue.shift();

  if (!next) return;

  activePermission = next;
}

if (typeof window !== "undefined") {
  (window as any).onNativePermissionResult = (
    granted: boolean,
  ): void => {
    if (!activePermission) return;

    clearTimeout(activePermission.timeout);
    activePermission.resolve(Boolean(granted));
    activePermission = null;

    processPermissionQueue();
  };
}

/** Hook-compatible permission API. */
export function usePermission() {
  const android =
    typeof window !== "undefined"
      ? (window as any).Android
      : null;

  const isAndroid =
    typeof android?.requestPermission === "function";

  function request(name: PermissionName): Promise<boolean> {
    if (!isAndroid) return Promise.resolve(true);

    return new Promise<boolean>((resolve) => {
      const pending: PermissionResolver = {
        resolve,
        timeout: setTimeout(() => {
          const index = permissionQueue.indexOf(pending);

          if (index !== -1) {
            permissionQueue.splice(index, 1);
            resolve(false);
            return;
          }

          if (activePermission === pending) {
            activePermission = null;
            resolve(false);
            processPermissionQueue();
          }
        }, 30_000),
      };

      permissionQueue.push(pending);
      processPermissionQueue();

      if (activePermission === pending) {
        try {
          android.requestPermission(name);
        } catch {
          clearTimeout(pending.timeout);
          activePermission = null;
          resolve(false);
          processPermissionQueue();
        }
      }
    });
  }

  async function has(name: PermissionName): Promise<boolean> {
    if (!isAndroid) return true;

    if (typeof android.hasPermission !== "function") {
      return false;
    }

    try {
      return Boolean(await android.hasPermission(name));
    } catch {
      return false;
    }
  }

  return {
    request,
    has,

    storage: () => request("storage"),
    camera: () => request("camera"),
    microphone: () => request("microphone"),
    notifications: () => request("notifications"),
    internet: () => request("internet"),
  };
}
