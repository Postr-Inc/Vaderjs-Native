# VaderNative

VaderNative is a framework for building native cross-platform applications with a React-like development experience. Build the web frontend with VaderJS, then use the CLI to run or package it for supported native platforms.

## Requirements

All platforms require [Bun](https://bun.sh). Node.js 18 or later is recommended for compatibility with native build tools.

### Windows

To build WinUI 3 desktop applications, install:

- Visual Studio 2022 with the **.NET Desktop Development** workload
- The [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0)

The Windows App SDK is managed by the VaderNative build script.

### Linux

Linux builds require a C++ compiler, `pkg-config`, GTK 3, WebKitGTK 4.1, libsoup 3,
JSON-GLib, and libsecret. Linux secure storage uses the desktop's Secret Service
(for example, GNOME Keyring or KDE Wallet); it does not fall back to browser storage.
Use a distro whose repositories provide `webkit2gtk-4.1` and `libsoup-3.0` development
packages. Ubuntu 20.04 (Focal) does not provide these packages in its standard repositories;
use Ubuntu 24.04 or newer on WSL instead.

On Ubuntu 24.04 or newer, install the build dependencies with:

```bash
sudo apt update
sudo apt install build-essential cmake git pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev libsoup-3.0-dev libjson-glib-dev libsecret-1-dev dpkg-dev
```

For WSL, keeping the project under the Linux home directory (for example, `~/projects`)
avoids Windows-mount permission limitations and is usually faster than building under `/mnt/c`.
The Linux template in `build/linux-src/linux` is retained between builds. The native
source tree is copied from the binary cache only when `binaryVersion` changes, and
`view.cpp` is not rewritten when its patched contents are unchanged.

On Fedora:

```bash
sudo dnf install gcc-c++ cmake git pkgconf-pkg-config gtk3-devel webkit2gtk4.1-devel libsoup3-devel json-glib-devel libsecret-devel rpm-build
```

The WebView C++ wrapper (`webview/webview.h`) is separate from WebKitGTK and is not
provided by those system packages. Install its headers once (the template currently uses
WebView 0.12.0):

```bash
mkdir -p ~/src
cd ~/src
git clone --depth 1 --branch 0.12.0 https://github.com/webview/webview.git
cmake -S webview -B webview/build \
  -DWEBVIEW_BUILD_TESTS=OFF \
  -DWEBVIEW_BUILD_EXAMPLES=OFF \
  -DWEBVIEW_BUILD_DOCS=OFF \
  -DWEBVIEW_BUILD_AMALGAMATION=OFF \
  -DWEBVIEW_BUILD_SHARED_LIBRARY=OFF \
  -DWEBVIEW_BUILD_STATIC_LIBRARY=OFF \
  -DWEBVIEW_INSTALL_TARGETS=ON
cmake --build webview/build
sudo cmake --install webview/build
```

By default, the build looks for the installed headers under `/usr/local/include` or
`/usr/include`. Set `WEBVIEW_INCLUDE_DIR` to a different include root if needed.

### Android

To build Android applications, install Android Studio and SDK Platform 34 (UpsideDownCake). Set the Android SDK environment variables:

On Linux, macOS, or WSL:

```bash
export ANDROID_HOME="$HOME/Android/Sdk"
export PATH="$PATH:$ANDROID_HOME/platform-tools"
```

On Windows, set `ANDROID_HOME` and add `%ANDROID_HOME%\platform-tools` to `PATH` in Environment Variables.

## Getting started

Install VaderNative in your project:

```bash
bun add vaderjs-native@latest
```

To scaffold a new project:

```bash
bun run vaderjs init my-app
cd my-app
```

The initializer installs the generated project's dependencies. The following examples show the main app files.

Create a page such as `app/index.tsx`:

```tsx
import * as Vader from "vaderjs-native";
import { router } from "../src/router";

export default function Home() {
  Vader.useEffect(() => {
    (async () => {
      const token = await Vader.secureStore.get("auth_token");
      if (!token) {
        router.navigate("/login");
      }
    })();
  }, []);

  return <div>Hello World</div>;
}
```

Create the application entry point in `App.tsx`:

```tsx
import * as Vader from "vaderjs-native";
import { useRoute } from "vaderjs-native/router";
import { router } from "./src/router";

function App() {
  const route = useRoute();

  if (!route) {
    const Fallback = router.getFallback();
    return <Fallback />;
  }

  const Component = route.route.component;
  return <Component params={route.params} />;
}

Vader.render(<App />, document.getElementById("app")!);
```

For routing, create `src/router.tsx`:

```tsx
import { createRouter } from "vaderjs-native/router";
import Home from "../app/index";
import Login from "../app/login";

export const router = createRouter({
  mode: "history",
  routes: [
    { path: "/", component: Home },
    { path: "/login", component: Login },
    { path: "/login/", component: Login },
  ],
  fallback: function NotFound() {
    return <div>404 - Page Not Found</div>;
  },
});
```

## Configuration

Configure the app and platform settings in `vaderjs.config.js`:

```javascript
export default {
  app: {
    name: "MoviesPlus",
    id: "com.moviesplus.app",
    version: { code: 1, name: "1.0.0" },
  },
  platforms: {
    android: {
      minSdk: 24,
      targetSdk: 34,
      permissions: ["INTERNET"],
      icon: "./public/android-icon.png",
    },
    windows: {
      sdkVersion: "10.0.19041.0",
      icon: "./public/windows/icon.ico",
    },
    linux: {
      maintainer: "Your Name <you@example.com>",
    },
  },
};
```

Set `platforms.linux.maintainer` to the publisher's name and email before distributing a Debian package.

## CLI workflow

### Project management

```bash
# Add, remove, or list plugins
bun run vaderjs add <plugin-name>
bun run vaderjs remove <plugin-name>
bun run vaderjs list_plugins
```

### Development

Development commands start the dev server and stream native logs where supported:

```bash
# Web development
bun run vaderjs dev

# Native development
bun run vaderjs windows:dev
bun run vaderjs android:dev
bun run vaderjs linux:dev
```

Linux development builds the native host once, launches it directly (without
creating or installing a `.deb`), and loads the frontend from the configured dev
server. Frontend changes rebuild and reload in the native window; changes to the
native C++ host require restarting `linux:dev`. Linux detects frontend changes
by polling project files, which also works around recursive filesystem watcher
limitations in WSL.

### Production builds

```bash
# Build the web frontend
bun run vaderjs build

# Build native applications
bun run vaderjs windows:build
bun run vaderjs android:build
bun run vaderjs linux:build

# Serve the production web build
bun run vaderjs serve
```

The Windows build creates a single-file executable in `release/`. The Linux build creates an executable and, when the corresponding package tools are installed, `.deb` and `.rpm` installer packages in `release/linux/`.

Linux exposes filesystem, window, and OS APIs through direct native WebView bindings.
HTTP requests are performed by libsoup in the application process. Secure storage uses
libsecret and the desktop Secret Service, which encrypts secrets at rest; without an
active, reachable Secret Service on the session bus, `secureStore.isAvailable()` returns
false and secure-store calls fail rather than using localStorage. External links use the
desktop URI handler, with WSL fallbacks through `wslview` and `explorer.exe`.
The Linux packages declare GTK, WebKitGTK, libsoup, JSON-GLib, and libsecret as system
dependencies rather than embedding the browser runtime. Install `dpkg-deb` to create a
Debian package and `rpmbuild` to create an RPM. At least one of these tools must be
available for a production Linux build to finish.
Linux package and executable names use a `vaderjs-` prefix to avoid collisions with system commands. Production builds embed the frontend resources in the executable and serve them over a local HTTP origin; development builds load the configured dev server.
The WebView C++ headers are needed only to compile the app; they are not required on
the end user's machine.

## Wiki

- [Wiki home](wiki/Home.md)
- [Linux development and native APIs](wiki/Linux.md)

## Native logging

VaderNative streams native logs to the terminal:

- **Windows:** Tails `app.log` using a shared-access stream, including when the app UI freezes.
- **Android:** Filters `logcat` to show the app's tags.

## Project structure

| Directory | Description |
| --- | --- |
| `App.tsx` | Root app component and frontend entry point |
| `app/` | Application pages |
| `src/` | Shared components, hooks, and business logic |
| `public/` | Images, fonts, and static assets |
| `dist/` | Generated web build output |
| `build/` | Generated native project files |

## Why VaderNative?

- **Native speed:** Updates are sent directly to native views.
- **Single-file Windows apps:** A simple executable distribution.
- **Bun-first tooling:** Uses Bun for the CLI and development workflow.
- **Terminal-first workflow:** Build, stream logs, and develop from one terminal.
- **File-based routing:** Build routes from your application structure.
- **SPA/MPA support:** Choose the application architecture that fits your project.
- **Plugin system and hot reloading:** Extend the framework and iterate quickly.
- **Cross-platform:** Build for web, Android, Windows, and Linux from one codebase.
