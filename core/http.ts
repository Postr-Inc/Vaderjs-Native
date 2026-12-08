/**
 * HTTP chunk (lazy-loaded).
 * Native-transport-aware HTTP + `useQuery` cache.
 */

async function callLinuxNative(name: string, ...args: unknown[]): Promise<any> {
  const binding = (window as any)[name];
  if (typeof binding !== "function") throw new Error(`Linux native binding "${name}" is unavailable.`);
  const result = await binding(...args);
  if (result && typeof result === "object" && result.error) throw new Error(result.error);
  return result;
}

function linuxPlatform(): boolean {
  return typeof window !== "undefined" && (window as any).__VADER_NATIVE_PLATFORM__ === "linux";
}
function windowsPlatform(): boolean {
  return typeof window !== "undefined" && !!(window as any).chrome?.webview?.postMessage;
}

(window as any).nativeHttpCallbacks = (window as any).nativeHttpCallbacks ?? {};
(window as any).nativeHttpResponse = (response: any) => {
  const cb = (window as any).nativeHttpCallbacks[response.id];
  if (cb) { cb(response); delete (window as any).nativeHttpCallbacks[response.id]; }
};

export interface HttpOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: any;
}

/**
 * Cross-platform HTTP request routed through the best native transport.
 *
 * @example
 * const { status, body } = await nativeHttp({ url: "https://api.example.com/me" });
 */
export async function nativeHttp(options: HttpOptions): Promise<{ status: number; body: any }> {
  const id = Math.random().toString(36).substring(2);
  return new Promise((resolve, reject) => {
    if ((window as any).Android) {
      (window as any).nativeHttpCallbacks[id] = (response: any) => {
        if (response.success) { let b = response.body; try { b = JSON.parse(response.body); } catch {} resolve({ status: response.status, body: b }); }
        else reject(new Error(response.error || "HTTP Request Failed"));
      };
      (window as any).Android.nativeHttp(JSON.stringify({
        id, url: options.url, method: options.method ?? "GET",
        headers: options.headers ?? {},
        body: options.body ? JSON.stringify(options.body) : null,
      }));
      return;
    }
    if (linuxPlatform()) {
      callLinuxNative("__vaderLinuxNativeHttp", JSON.stringify({
        url: options.url, method: options.method ?? "GET",
        headers: options.headers ?? {}, body: options.body ?? null,
      })).then((response) => {
        if (response?.error) return reject(new Error(response.error));
        let b = response.body;
        if (typeof b === "string") { try { b = JSON.parse(b); } catch {} }
        resolve({ ...response, body: b });
      }, reject);
      return;
    }
    if (windowsPlatform()) {
      const handler = (event: any) => {
        if (event.data.id === id) {
          (window as any).chrome.webview.removeEventListener("message", handler);
          const payload = event.data.data;
          if (payload?.body) { try { payload.body = JSON.parse(payload.body); } catch {} }
          if (event.data.error) reject(new Error(event.data.error));
          else resolve(payload);
        }
      };
      (window as any).chrome.webview.addEventListener("message", handler);
      (window as any).chrome.webview.postMessage({
        command: "http", id, url: options.url, method: options.method ?? "GET",
        headers: options.headers ?? {}, body: options.body ?? null,
      });
      return;
    }
    fetch(options.url, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(async (res) => {
      const ct = res.headers.get("Content-Type") || "";
      const b = ct.includes("application/json") ? await res.json() : await res.text();
      resolve({ status: res.status, body: b });
    }).catch(reject);
  });
}