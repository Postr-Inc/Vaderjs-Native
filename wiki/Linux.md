# Linux Development and Native APIs

## Build and run

Linux development requires Bun, a C++ compiler, `pkg-config`, GTK 3, WebKitGTK
4.1, libsoup 3, JSON-GLib, and libsecret. See the [Linux requirements in the
README](../README.md#linux) for distro-specific package commands.

From the project directory:

```bash
# Start the Linux native app and the frontend development server
bun run vaderjs linux:dev

# Build the production Linux app and installer packages
bun run vaderjs linux:build
```

Development mode serves the frontend from the configured dev server and reloads
frontend changes. Changes to the native C++ host require restarting
`linux:dev`. In WSL, keep the project under the Linux home directory when
possible to avoid Windows-mount performance and permission issues.

The Linux native template is cached under `build/linux-src/linux` and refreshed
when `binaryVersion` changes. The build patches native API bindings in the
cached `view.cpp` and only rewrites it when the patched source differs.

## Native APIs

Linux calls native functions through WebView bindings in the C++ host. Sensitive
operations are handled by the native backend, not browser storage or a
Windows/Android `postMessage` bridge.

- **Platform:** `Vader.platform()` and `window.Vader.os.platform()`.
- **Filesystem:** `Vader.FS` provides native file and directory operations.
- **HTTP:** `Vader.nativeHttp()` uses libsoup in the application process.
  Linux also routes the global `fetch` override through that native HTTP layer.
- **Secure storage:** `Vader.secureStore` uses libsecret and the session-bus
  Secret Service, such as GNOME Keyring or KDE Wallet. If the service is not
  available, `isAvailable()` returns `false` and storage calls fail; secrets
  are never silently moved to `localStorage`.
- **App integration:** `Vader.App` exposes native window operations, external
  links, and file-manager reveal actions. If the desktop URI handler cannot
  launch a link, WSL tries `wslview` and `explorer.exe`; other Linux systems try
  `xdg-open`.

In WSL, an error saying `org.freedesktop.secrets` is not provided by any
`.service` files means there is no Secret Service provider available to the
current session. Secure-storage checks should be skipped until a provider is
installed and running.

## Linux API test screen

[`test/App.tsx`](../test/App.tsx) includes automatic checks for platform
detection, the native `getPlatform` binding, filesystem operations, secure
storage, native HTTP GET/POST, and the global `fetch` override. The POST check
sends only a synthetic marker to `httpbin.org`; it needs internet access.

External-link, file-manager, resize, and close actions are manual because they
have visible side effects. The test deliberately does not call
`secureStore.clear()`, since that removes every app secret.
