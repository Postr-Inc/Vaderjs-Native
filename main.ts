#!/usr/bin/env bun

import path from "path";
import { logger, colors } from "./cli/logger";
import { initProject } from "./cli";
import { loadConfig, defineConfig } from "./cli/config/load";
import { createVaderAPI } from "./cli/config/plugins";
import { FileWatcher } from "./cli/watcher";
import { buildAll, disposeMpaContext } from "./cli/build";
import { runUpdate, ensureBinary, type BuildTarget } from "./cli/binaries/update";
import { readVaderLock } from "./cli/binaries/lock";
import { addPlugin, removePlugin, listPlugins } from "./cli/plugins/manage";
import { androidDev } from "./cli/android/dev.js";
import { buildAndroid } from "./cli/android/build";
import { buildWindows } from "./cli/windows/build";
import openWinApp from "./cli/windows/dev";
import { openLinuxApp } from "./cli/linux/dev";
import linuxBuild from "./cli/linux/build";
import runDevServer, { runProdServer } from "./cli/web/server";
import type { Config } from "./config";
import { buildIOS } from "./cli/ios/build";
import { iosDev } from "./cli/ios/dev";
import { buildMacOS } from "vaderjs-native/cli/mac/build";
import { macDev } from "vaderjs-native/cli/mac/dev";

const PROJECT_ROOT = process.cwd();
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const DIST_DIR = path.join(PROJECT_ROOT, "dist");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
const VADER_SRC_PATH = path.join(
  PROJECT_ROOT,
  "node_modules",
  "vaderjs-native",
  "index.ts"
);
const TEMP_SRC_DIR = path.join(PROJECT_ROOT, ".vader_temp_src");

let config: Config = {};
const htmlInjections: string[] = [];
const api = createVaderAPI({
  projectRoot: PROJECT_ROOT,
  distDir: DIST_DIR,
  publicDir: PUBLIC_DIR,
  htmlInjections,
});

const watcher = new FileWatcher({
  projectRoot: PROJECT_ROOT,
  distDir: DIST_DIR,
  tempSrcDir: TEMP_SRC_DIR,
});

export async function doBuild(
  isDev: boolean,
  bin?: { version: string; platform: BuildTarget }
) {
  await buildAll({
    projectRoot: PROJECT_ROOT,
    distDir: DIST_DIR,
    publicDir: PUBLIC_DIR,
    srcDir: SRC_DIR,
    tempSrcDir: TEMP_SRC_DIR,
    vaderSrcPath: VADER_SRC_PATH,
    isDev,
    config,
    api,
    htmlInjections,
  });

  if (bin) {
    await Bun.write(
      path.join(DIST_DIR, ".vader-build.json"),
      JSON.stringify(
        {
          binaryVersion: bin.version,
          platform: bin.platform,
          hostPlatform: process.platform,
          mode: isDev ? "development" : "production",
          builtAt: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    );
  }
}

async function inferPlatforms(projectRoot: string): Promise<BuildTarget[]> {
  const lock = await readVaderLock(projectRoot);
  if (lock?.binaries) {
    const keys = Object.keys(lock.binaries) as BuildTarget[];
    if (keys.length > 0) return keys;
  }
  if (process.platform === "win32") return ["windows"];
  return ["linux"];
}

async function main() {
  const colors = {
  red: '\x1b[31m',
  brightRed: '\x1b[91m',
  yellow: '\x1b[33m',
  gray: '\x1b[90m',
  reset: '\x1b[0m',
};

const banner = `
${colors.red}
 __      __    _    ____  _____ ____  
 \\ \\    / /   / \\  |  _ \\| ____|  _ \\ 
  \\ \\  / /   / _ \\ | | | |  _| | |_) |
   \\ \\/ /   / ___ \\| |_| | |___|  _ < 
    \\__/   /_/   \\_\\____/|_____|_| \\_\\
${colors.reset}`;

const quote = `
${colors.gray}   "I find your lack of faith disturbing."${colors.reset}
${colors.yellow}                    — Darth Vader${colors.reset}
`;

console.log(banner + quote);

  const command = process.argv[2];
  const arg = process.argv[3];

  globalThis.isDev = command?.includes("dev") || false;
  globalThis.isBuildingForWindows = command?.includes("windows") || false;

  if (command === "init") {
    await initProject(arg);
    return;
  }

  config = await loadConfig();
  config.port = config.port || 3000;

  const handlers: Record<string, () => Promise<void>> = {
    add: async () => {
      if (!arg) {
        logger.error("Please specify a plugin to add.");
        process.exit(1);
      }
      await addPlugin(arg);
    },
    list_plugins: async () => listPlugins(config),
    remove: async () => {
      if (!arg) {
        logger.error("Please specify a plugin to remove.");
        process.exit(1);
      }
      await removePlugin(arg);
    },

    update: async () => {
      const apply = arg === "--apply" || arg === "-y";
      const pin = arg === "--pin";
      const unpin = arg === "--unpin";

      const targetFlag = process.argv
        .find((a) => a.startsWith("--target="))
        ?.slice("--target=".length);
      const explicit = targetFlag
        ?.split(",")
        .map((s) => s.trim())
        .filter(
          (s): s is BuildTarget =>
            s === "windows" || s === "linux" || s === "android"
        );

      const platforms: BuildTarget[] =
        explicit && explicit.length > 0
          ? explicit
          : await inferPlatforms(PROJECT_ROOT);

      await runUpdate(PROJECT_ROOT, platforms, apply, pin, unpin);
    },

    dev: async () => {
      globalThis.isDev = true;
      await runDevServer();
    },

    "android:dev": async () => {
      const bin = await ensureBinary(PROJECT_ROOT, "android");
      await doBuild(true, bin);
      await androidDev();
    },
    "android:build": async () => {
      const bin = await ensureBinary(PROJECT_ROOT, "android");
      await doBuild(false, bin);
      await buildAndroid(false);
      logger.success("Android build completed 🚀");
    },

    "windows:dev": async () => {
      const bin = await ensureBinary(PROJECT_ROOT, "windows");
      await doBuild(true, bin);
      await buildWindows(true);
      await runDevServer();
      await openWinApp();
    },
    "windows:build": async () => {
      const bin = await ensureBinary(PROJECT_ROOT, "windows");
      await doBuild(false, bin);
      await buildWindows(false);
      logger.success("Windows build completed 🚀");
    },

    "linux:dev": async () => {
      const bin = await ensureBinary(PROJECT_ROOT, "linux");
      await doBuild(true, bin);
      const devBinary = await linuxBuild(true);
      await runDevServer({ build: false });
      openLinuxApp(devBinary, config.server.port || 3000);
    },
    "macos:build": async () => {
      console.log("Warning!!!!! Macos Is Highly Experimental if any errors persist make a pr or create an issue thanks!")
      const bin = await ensureBinary(PROJECT_ROOT, "macos")
      await doBuild(false, bin)
      const binary = await buildMacOS({
        bin: bin.path,
        projectRoot: PROJECT_ROOT,
        distDir:  path.join(PROJECT_ROOT, "dist"), 
        dev: false,
        config, 
      })
      logger.success(`Mac os Build Completed: ${binary}`)
    },
    "macos:dev": async () => {
      console.log("Warning!!!!! Macos Is Highly Experimental if any errors persist make a pr or create an issue thanks!")
      const bin = await ensureBinary(PROJECT_ROOT, "macos")
      await doBuild(false, bin)
      await macDev(bin.path)
    },
    "ios:build": async () => { 
      console.log("Warning!!!!! IOS Is Highly Experimental if any errors persist make a pr or create an issue thanks!")
      const binary = await ensureBinary(PROJECT_ROOT, "ios");

      await doBuild(false, binary);

      const config = await loadConfig();

      const output = await buildIOS({
        bin: binary.path,
        projectRoot: PROJECT_ROOT,
        distDir: path.join(PROJECT_ROOT, "dist"),
        config,
      });

      logger.success(`iOS build completed: ${output.localPath} 🚀`);
    },
    "ios:dev": async () => {
      console.log("Warning!!!!! IOS Is Highly Experimental if any errors persist make a pr or create an issue thanks!")
      const bin = await ensureBinary(PROJECT_ROOT, "ios")
      await doBuild(false, bin)
      await iosDev(bin.path)
    },
    "linux:build": async () => {
      const bin = await ensureBinary(PROJECT_ROOT, "linux");
      await doBuild(false, bin);
      await linuxBuild();
      logger.success("Linux build completed 🚀");
    },

    build: async () => {
      await doBuild(false);
    },
    serve: async () => {
      await runProdServer();
    },
  };

  if (command && command in handlers) {
    await handlers[command]();
  } else {
    logger.error(`Unknown command: ${command ?? ""}`);
    logger.info(`
Available commands:
  dev            Start dev server
  build          Build for production
  serve          Build + serve production
  init [dir]     Create a new Vader project
  add <plugin>   Add a Vader plugin
  remove <plugin> Remove a Vader plugin
  update [--apply|--pin|--unpin] [--target=windows,linux] Update vaderjs-native and native binaries
  list_plugins   List currently installed Vaderjs plugins
  android:dev    Start Android development
  android:build  Build Android app
  windows:dev    Start Windows development
  windows:build  Build Windows app
  linux:dev      Start Linux development
  linux:build    Build Linux packages
  ios:build      Build Ios App
  ios:dev        Start Ios Development
  macos:dev      Start Mac Development
  macos:build    Build Mac App
    `.trim());
    process.exit(1);
  }
}

// Top-level exports first — these are hoisted so order doesn't matter,
// but keeping them together makes the module surface obvious.
export { loadConfig, defineConfig, buildAll };
export { watcher };
export { disposeMpaContext };
export default { loadConfig, defineConfig, buildAll };

// Runtime guards.
process.on("unhandledRejection", (err) =>
  logger.error("Unhandled Promise rejection:", err)
);
process.on("uncaughtException", (err) => {
  logger.error("Uncaught Exception:", err);
  process.exit(1);
});

// Bun runs this file as ESM; `require.main === module` doesn't exist.
// Just call main() unconditionally — if someone imports this module for
// programmatic use, they'll use the named exports, not the CLI.
main().catch((err) => {
  logger.error("An unexpected error occurred:", err);
  process.exit(1);
});