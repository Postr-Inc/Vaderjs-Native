#!/usr/bin/env bun

import { build, serve } from "bun";
import { context as createBuildContext, type BuildOptions } from "esbuild";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { initProject } from "./cli";
import { logger, timedStep } from "./cli/logger";
import { colors } from "./cli/logger";
import { androidDev } from "./cli/android/dev.js";
import { buildAndroid } from "./cli/android/build";
import { buildWindows } from "./cli/windows/build";
import openWinApp from "./cli/windows/dev";
import openLinuxApp from "./cli/linux/dev";
import { Config } from "./config";
import linuxBuild from "./cli/linux/build";
import runDevServer, { runProdServer } from "./cli/web/server";

// --- CONSTANTS ---
const PROJECT_ROOT = process.cwd();
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const DIST_DIR = path.join(PROJECT_ROOT, "dist");
const SRC_DIR = path.join(PROJECT_ROOT, "src");
const VADER_SRC_PATH = path.join(PROJECT_ROOT, "node_modules", "vaderjs-native", "index.ts");
const TEMP_SRC_DIR = path.join(PROJECT_ROOT, ".vader_temp_src");

// --- CACHE SYSTEM ---
const buildCache = new Map<string, { mtime: number; hash: string }>();
const configCache = new Map<string, { config: Config; mtime: number }>();
let config: Config = {};
let htmlInjections: string[] = [];
let mpaBuildContext: Awaited<ReturnType<typeof createBuildContext>> | null = null;

// --- SIMPLIFIED WATCHER ---
class FileWatcher {
  private watchers: Map<string, any>;
  private onChangeCallbacks: Array<(filePath: string) => void>;
  private isRebuilding: boolean;
  private lastRebuildTime: number;
  private readonly REBUILD_COOLDOWN = 1000;

  constructor() {
    this.watchers = new Map();
    this.onChangeCallbacks = [];
    this.isRebuilding = false;
    this.lastRebuildTime = 0;
  }

  shouldIgnorePath(filePath: string): boolean {
    const normalized = path.normalize(filePath);
    // Ignore dist folder and its contents
    if (normalized.includes(path.normalize(DIST_DIR))) {
      return true;
    }
    // Ignore node_modules
    if (normalized.includes(path.normalize('node_modules'))) {
      return true;
    }
    // Ignore .git folder
    if (normalized.includes(path.normalize('.git'))) {
      return true;
    }
    // Ignore the temporary source directory
    if (normalized.includes(path.normalize(TEMP_SRC_DIR))) {
      return true;
    }
    return false;
  }

  async watchDirectory(dirPath: string, recursive = true): Promise<void> {
    // Skip if directory should be ignored
    if (this.shouldIgnorePath(dirPath) || !fsSync.existsSync(dirPath)) {
      return;
    }

    try {
      // Close existing watcher if any
      if (this.watchers.has(dirPath)) {
        try {
          this.watchers.get(dirPath).close();
        } catch (err) {
          // Ignore close errors
        }
      }

      // Create new watcher
      const watcher = fsSync.watch(dirPath, { recursive }, (eventType: string, filename: string | null) => {
        if (!filename) return;

        const changedFile = path.join(dirPath, filename);
        const normalizedChanged = path.normalize(changedFile);

        // Skip if file should be ignored
        if (this.shouldIgnorePath(normalizedChanged)) {
          return;
        }

        // Check if this is a file we care about
        if (this.shouldTriggerRebuild(normalizedChanged)) {
          logger.info(`File changed: ${path.relative(PROJECT_ROOT, normalizedChanged)}`);

          // Only trigger if not already rebuilding and cooldown has passed
          const now = Date.now();
          if (!this.isRebuilding && (now - this.lastRebuildTime) > this.REBUILD_COOLDOWN) {
            this.triggerChange(normalizedChanged);
          } else if (this.isRebuilding) {
            logger.info(`Skipping rebuild - already rebuilding`);
          } else {
            logger.info(`Skipping rebuild - cooldown period`);
          }
        }
      });

      watcher.on('error', (err: Error) => {
        logger.warn(`Watcher error on ${dirPath}:`, err.message);
      });

      this.watchers.set(dirPath, watcher);

      logger.info(`Watching directory: ${path.relative(PROJECT_ROOT, dirPath)}`);
    } catch (err: any) {
      logger.warn(`Could not watch directory ${dirPath}:`, err.message);
    }
  }

  shouldTriggerRebuild(filePath: string): boolean {
    // Only trigger rebuild for specific file types
    const ext = path.extname(filePath).toLowerCase();
    const triggerExtensions = ['.js', '.jsx', '.ts', '.tsx', '.css', '.html', '.json', '.config.js', '.config.ts'];
    return triggerExtensions.includes(ext) || ext === '';
  }

  triggerChange(filePath: string): void {
    for (const callback of this.onChangeCallbacks) {
      try {
        callback(filePath);
      } catch (err) {
        logger.error("Change callback error:", err);
      }
    }
  }

  onChange(callback: (filePath: string) => void): () => void {
    this.onChangeCallbacks.push(callback);
    return () => {
      const index = this.onChangeCallbacks.indexOf(callback);
      if (index > -1) this.onChangeCallbacks.splice(index, 1);
    };
  }

  setRebuilding(state: boolean): void {
    this.isRebuilding = state;
    if (state) {
      this.lastRebuildTime = Date.now();
    }
  }

  clear(): void {
    for (const [dir, watcher] of this.watchers) {
      try {
        watcher.close();
      } catch (err) {
        // Ignore close errors
      }
    }
    this.watchers.clear();
    this.onChangeCallbacks = [];
    this.isRebuilding = false;
  }
}

const watcher = new FileWatcher();

// --- CONFIG & PLUGIN SYSTEM ---
interface VaderAPI {
  runCommand: (cmd: string | string[]) => Promise<void>;
  injectHTML: (content: string) => void;
  log: {
    warn: (msg: string) => void;
    info: (msg: string) => void;
    success: (msg: string) => void;
    step: (msg: string) => void;
  };
  getProjectRoot: () => string;
  getDistDir: () => string;
  getPublicDir: () => string;
}

const vaderAPI: VaderAPI = {
  runCommand: async (cmd) => {
    if (typeof cmd === "string") cmd = cmd.split(" ");
    const p = Bun.spawn(cmd);
    await p.exited;
  },
  injectHTML: (content) => htmlInjections.push(content),
  log: {
    warn: (msg) => logger.warn(msg),
    info: (msg) => logger.info(msg),
    success: (msg) => logger.success(msg),
    step: (msg) => logger.step(msg)
  },
  getProjectRoot: () => PROJECT_ROOT,
  getDistDir: () => DIST_DIR,
  getPublicDir: () => PUBLIC_DIR,
};

// Optimized config loading with cache
export async function loadConfig(projectDir?: string): Promise<Config> {
  projectDir = projectDir || process.cwd();
  const configKey = `config-${projectDir}`;

  const configPathJs = path.join(projectDir, "vaderjs.config.js");
  const configPathTs = path.join(projectDir, "vaderjs.config.ts");

  let configPath: string | null = null;
  let stat: any = null;

  // Find which config file exists
  try {
    stat = await fs.stat(configPathTs);
    configPath = configPathTs;
  } catch {
    try {
      stat = await fs.stat(configPathJs);
      configPath = configPathJs;
    } catch {
      return {}; // No config file
    }
  }

  // Check cache
  if (stat && configPath) {
    const cached = configCache.get(configKey);
    if (cached && cached.mtime === stat.mtimeMs) {
      return cached.config;
    }

    // Load config
    const userConfig = (await import(`file://${configPath}`)).default;
    configCache.set(configKey, { config: userConfig, mtime: stat.mtimeMs });
    return userConfig;
  }

  return {};
}

export function defineConfig(config: Config): Config {
  return config;
}

async function runPluginHook(hookName: string): Promise<void> {
  if (!config.plugins) return;

  const pluginPromises = config.plugins.map(async (plugin) => {
    if (typeof plugin[hookName] === "function") {
      try {
        await plugin[hookName](vaderAPI);
      } catch (e) {
        logger.error(`Plugin hook error (${hookName} in ${plugin.name || 'anonymous'}):`, e);
      }
    }
  });

  await Promise.all(pluginPromises);
}

// --- OPTIMIZED BUILD HELPERS ---

// Helper to find App.tsx in project root
function findAppFile(): string | null {
  const possiblePaths = [
    path.join(PROJECT_ROOT, "App.tsx"),
    path.join(PROJECT_ROOT, "App.jsx"),
    path.join(PROJECT_ROOT, "App.ts"),
    path.join(PROJECT_ROOT, "App.js")
  ];

  for (const appPath of possiblePaths) {
    if (fsSync.existsSync(appPath)) {
      return appPath;
    }
  }

  return null;
}

// Helper to find route files in src/pages or src/routes
async function findRouteFiles(): Promise<string[]> {
  const routes: string[] = [];

  // Look for pages in src/pages or src/routes
  const possibleDirs = [
    path.join(PROJECT_ROOT, "src", "pages"),
    path.join(PROJECT_ROOT, "src", "routes")
  ];

  for (const dir of possibleDirs) {
    if (fsSync.existsSync(dir)) {
      await collectRouteFiles(dir, routes);
    }
  }

  return routes;
}

async function collectRouteFiles(dir: string, routes: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await collectRouteFiles(fullPath, routes);
    } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.jsx')) {
      // Check if it's a route component (not layout or other)
      if (!entry.name.includes('.layout.') && !entry.name.includes('.component.')) {
        routes.push(fullPath);
      }
    }
  }
}

// File hashing for cache invalidation
async function getFileHash(filepath: string): Promise<string> {
  const content = await fs.readFile(filepath);
  return Bun.hash(content).toString(16);
}

// Check if file needs rebuild
async function needsRebuild(sourcePath: string, destPath: string): Promise<boolean> {
  try {
    const [sourceStat, destStat] = await Promise.all([
      fs.stat(sourcePath),
      fs.stat(destPath).catch(() => null)
    ]);

    if (!destStat) return true;

    const cacheKey = `${sourcePath}:${destPath}`;
    const cached = buildCache.get(cacheKey);

    if (cached && cached.mtime === sourceStat.mtimeMs) {
      return false;
    }

    // Check if content changed
    const hash = await getFileHash(sourcePath);
    if (cached && cached.hash === hash) {
      buildCache.set(cacheKey, { mtime: sourceStat.mtimeMs, hash });
      return false;
    }

    return true;
  } catch {
    return true;
  }
}

// Parallel file operations
async function parallelForEach<T>(
  items: T[],
  callback: (item: T, index: number) => Promise<void>,
  concurrency = 4
): Promise<void> {
  const chunks = [];
  for (let i = 0; i < items.length; i += concurrency) {
    chunks.push(items.slice(i, i + concurrency));
  }

  for (const chunk of chunks) {
    await Promise.all(chunk.map((item, index) => callback(item, index)));
  }
}

async function copyIfNeeded(src: string, dest: string): Promise<void> {
  const cacheKey = `copy-${src}`;
  const stat = await fs.stat(src).catch(() => null);
  if (!stat) return;

  const cached = buildCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs) {
    return;
  }

  await fs.copyFile(src, dest);
  buildCache.set(cacheKey, { mtime: stat.mtimeMs, hash: await getFileHash(src) });
}

 /**
 * Step 1: Transpile and bundle the core VaderJS runtime with code splitting.
 *
 * Emits (Bun bundler):
 *   dist/src/vader/index.js            ← import-map target (stable name)
 *   dist/src/vader/chunk-<hash>.js     ← lazy chunks (immutable-cacheable)
 *   dist/src/vader/index.js.map + chunk-*.js.map
 *
 * Uses Bun's native bundler — no esbuild dependency for the runtime.
 */
 async function buildVaderCore(): Promise<Record<string, string>> {
  if (!fsSync.existsSync(VADER_SRC_PATH)) {
    logger.error("VaderJS source not found:", VADER_SRC_PATH);
    throw new Error("Missing vaderjs dependency.");
  }

  const outDir = path.join(DIST_DIR, "src", "vader");
  
  // Clean old chunks every time to prevent stale cache issues
  if (fsSync.existsSync(outDir)) {
    await fs.rm(outDir, { recursive: true, force: true });
  }
  await fs.mkdir(outDir, { recursive: true });

  const result = await build({
    entrypoints: [VADER_SRC_PATH],
    outdir: outDir,
    target: "browser",
    format: "esm",
    bundle: true,
    splitting: true,       // 🟢 Forces Bun to split dynamic imports
    minify: false,
    sourcemap: "external",
    jsx: {
      runtime: "automatic",
      importSource: "vaderjs-native",
    },
    naming: {
      entry: "[name]-[hash].js",   // Bun will hash this
      chunk: "[name]-[hash].js",   // Name chunks by the file they came from
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify(
        process.env.VADER_DEV_MODE === "true" ? "development" : "production"
      ),
    },
    metafile: true,
  });

  if (!result.success) {
    for (const log of result.logs) logger.error(String(log));
    throw new Error("VaderJS runtime build failed.");
  }

  const chunks = result.outputs.filter((o) => o.kind === "chunk");
  const entry = result.outputs.find((o) => o.kind === "entry-point");
  if (!entry) throw new Error("No entrypoint found in Bun output.");

  const entryFileName = path.basename(entry.path);

  // 🟢 Build the exact import map to prevent trailing slash/directory 404s
  const importMap: Record<string, string> = {
    "vaderjs-native": `./src/vader/${entryFileName}`,
    "vaderjs": `./src/vader/${entryFileName}`, // Fallback for Bun's occasional alias
    "vaderjs-native/": "./src/vader/",         // Wildcard fallback
    "vaderjs/": "./src/vader/",                // Wildcard fallback
  };

  // Map each specific chunk directly
  for (const chunk of chunks) {
    const base = path.basename(chunk.path); // e.g., "router-abc123.js"
    const moduleName = base.split("-")[0];  // e.g., "router"
    importMap[`vaderjs-native/${moduleName}`] = `./src/vader/${base}`;
    importMap[`vaderjs/${moduleName}`] = `./src/vader/${base}`;
  }

  logger.info(`✅ VaderJS runtime split into ${chunks.length} chunk(s):`);
  for (const c of chunks) logger.info(`  ${path.basename(c.path)}`);
  logger.info(`✅ Generated ${Object.keys(importMap).length} import map entries.`);

  return importMap;
}

/**
 * Step 2: Patches source code to remove server-side hook imports
 */
function patchHooksUsage(code: string): string {
  return code.replace(/import\s+{[^}]*use(State|Effect|Memo|Navigation)[^}]*}\s+from\s+['"]vaderjs['"];?\n?/g, "");
}

function publicAssetPlugin() {
  return {
    name: "public-asset-replacer",
    setup(build: any) {
      build.onLoad({ filter: /\.(js|ts|jsx|tsx|html)$/ }, async (args: any) => {
        const stat = await fs.stat(args.path).catch(() => null);
        if (!stat) return null;

        let code = await fs.readFile(args.path, "utf8");

        // Process asset paths in parallel
        const assetMatches = [...code.matchAll(/\{\{public:(.+?)\}\}/g)];
        const processedAssets = await Promise.all(
          assetMatches.map(async (match) => {
            const relPath = match[1].trim();
            const absPath = path.join(PUBLIC_DIR, relPath);
            try {
              await fs.access(absPath);
              return { match: match[0], replacement: "/" + relPath.replace(/\\/g, "/") };
            } catch {
              logger.warn(`Public asset not found: ${relPath}`);
              return { match: match[0], replacement: relPath };
            }
          })
        );

        for (const { match, replacement } of processedAssets) {
          code = code.replace(match, replacement);
        }
        return { contents: code, loader: getLoader(args.path) };
      });
    },
  };
}

function getLoader(filepath: string): string {
  if (filepath.endsWith(".html")) return "text";
  if (filepath.endsWith(".tsx")) return "tsx";
  if (filepath.endsWith(".jsx")) return "jsx";
  if (filepath.endsWith(".ts")) return "ts";
  return "js";
}

/**
 * Step 3: Pre-processes all files in `/src` into a temporary directory (parallel)
 */
async function preprocessSources(srcDir: string, tempDir: string): Promise<void> {
  await fs.mkdir(tempDir, { recursive: true });

  const entries = await fs.readdir(srcDir, { withFileTypes: true });

  await parallelForEach(entries, async (entry) => {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(tempDir, entry.name);

    if (entry.isDirectory()) {
      await preprocessSources(srcPath, destPath);
    } else if (/\.(tsx|jsx|ts|js)$/.test(entry.name)) {
      const content = await fs.readFile(srcPath, "utf8");
      const processed = patchHooksUsage(content);
      await fs.writeFile(destPath, processed);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  });
}

/**
 * Step 4: Build the application's source code from the preprocessed temp directory
 */
 async function buildSrc(): Promise<void> {
  if (!fsSync.existsSync(SRC_DIR)) return;

  // Clean temp dir if exists
  if (fsSync.existsSync(TEMP_SRC_DIR)) {
    await fs.rm(TEMP_SRC_DIR, { recursive: true, force: true });
  }

  await preprocessSources(SRC_DIR, TEMP_SRC_DIR);

  const entrypoints: string[] = [];
  function collectEntries(dir: string): void {
    const items = fsSync.readdirSync(dir, { withFileTypes: true });
    for (const item of items) {
      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        collectEntries(fullPath);
      } else if (/\.(ts|tsx|js|jsx)$/.test(item.name)) {
        entrypoints.push(fullPath);
      }
    }
  }

  collectEntries(TEMP_SRC_DIR);

  if (entrypoints.length === 0) {
    logger.info("No source files found in /src to build.");
    return;
  }

  const outDir = path.join(DIST_DIR, "src");
  await fs.mkdir(outDir, { recursive: true });

  // Build in chunks to avoid memory issues
  const CHUNK_SIZE = 10;
  for (let i = 0; i < entrypoints.length; i += CHUNK_SIZE) {
    const chunk = entrypoints.slice(i, i + CHUNK_SIZE);

    const result = await build({
      entrypoints: chunk,
      outdir: outDir,
      root: TEMP_SRC_DIR,
      naming: { entry: "[dir]/[name].js" },
      target: "browser",
      format: "esm",
      bundle: true,          // ← IMPORTANT: see note below
      splitting: false,      // src/ is per-file; the runtime owns the chunking
      sourcemap: "external",
      minify: false,
      jsx: { runtime: "automatic", importSource: "vaderjs-native" },
      env: "inline",
      publicPath: "/",
      loader: {
        ".png": "file",
        ".svg": "file",
        ".txt": "text",
        ".json": "json",
      },
      // Keep the runtime AND its subpaths as bare specifiers so the
      // import map resolves them at runtime, not the bundler.
      external: ["vaderjs-native", "vaderjs-native/*"],
      plugins: [publicAssetPlugin()],
      metafile: true,
    });

    if (!result.success) {
      for (const log of result.logs) logger.error(String(log));
      throw new Error(`Failed to build /src chunk ${i / CHUNK_SIZE + 1}`);
    }
  }
}

/**
 * Step 5: Copy all assets from the `/public` directory to `/dist` (incremental)
 */
async function copyPublicAssets(): Promise<void> {
  if (!fsSync.existsSync(PUBLIC_DIR)) return;

  await fs.mkdir(DIST_DIR, { recursive: true });

  const items = await fs.readdir(PUBLIC_DIR, { withFileTypes: true });

  await parallelForEach(items, async (item) => {
    const srcPath = path.join(PUBLIC_DIR, item.name);
    const destPath = path.join(DIST_DIR, item.name);

    if (item.isDirectory()) {
      await copyPublicAssetsRecursive(srcPath, destPath);
    } else {
      await copyIfNeeded(srcPath, destPath);
    }
  });
}

async function copyPublicAssetsRecursive(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const items = await fs.readdir(srcDir, { withFileTypes: true });

  await parallelForEach(items, async (item) => {
    const srcPath = path.join(srcDir, item.name);
    const destPath = path.join(destDir, item.name);

    if (item.isDirectory()) {
      await copyPublicAssetsRecursive(srcPath, destPath);
    } else {
      await copyIfNeeded(srcPath, destPath);
    }
  });
}

/**
 * Build configured global CSS entrypoints and register their stylesheet links
 * for insertion into the generated HTML document's <head>.
 *
 * CSS is bundled per configured entrypoint, so CSS @import statements and
 * referenced assets are resolved by the bundler. Output filenames are
 * deterministic and prefixed with the entry index to avoid basename clashes.
 */
async function buildStyles(isDev = false): Promise<void> {
  const styleFiles = config.importCSS?.files ?? [];

  if (styleFiles.length === 0) {
    logger.info("No global styles configured.");
    return;
  }

  const stylesDir = path.join(DIST_DIR, "styles");
  await fs.mkdir(stylesDir, { recursive: true });

  logger.step("Building global styles");
  logger.info(`Loaded global styles: ${JSON.stringify(styleFiles)}`);
  logger.info(`Project root: ${PROJECT_ROOT}`);

  const stylesheetLinks: string[] = [];

  for (const [index, configuredFile] of styleFiles.entries()) {
    const sourcePath = path.resolve(PROJECT_ROOT, configuredFile);
    const sourceStat = await fs.stat(sourcePath).catch(() => null);

    if (!sourceStat?.isFile()) {
      throw new Error(`Configured stylesheet not found: ${configuredFile}`);
    }

    if (!/\.css$/i.test(sourcePath)) {
      throw new Error(`Global style entrypoint must be a CSS file: ${configuredFile}`);
    }

    const relativeName = path.relative(PROJECT_ROOT, sourcePath)
      .replace(/\.[^.]+$/, "")
      .split(path.sep)
      .join("-")
      .replace(/[^a-zA-Z0-9_-]/g, "-");

    const outputName = `${index}-${relativeName || "global"}.css`;

    const result = await build({
      entrypoints: [sourcePath],
      outdir: stylesDir,
      naming: {
        entry: outputName,
        asset: "assets/[name]-[hash].[ext]"
      },
      bundle: true,
      target: "browser",
      minify: !isDev,
      sourcemap: isDev ? "external" : false,
      publicPath: "",
      loader: {
        ".png": "file",
        ".jpg": "file",
        ".jpeg": "file",
        ".gif": "file",
        ".webp": "file",
        ".svg": "file",
        ".woff": "file",
        ".woff2": "file",
        ".ttf": "file",
        ".otf": "file",
        ".eot": "file"
      }
    });

    if (!result.success) {
      const details = result.logs?.map((log: any) => log.message).join("\n");
      throw new Error(`Failed to build stylesheet ${configuredFile}${details ? `:\n${details}` : ""}`);
    }

    stylesheetLinks.push(
      `<link rel="stylesheet" href="./styles/${outputName}">`
    );

    logger.success(`Built stylesheet: ${configuredFile}`);
  }

  // buildSPAHtml() consumes htmlInjections and places these links in <head>.
  htmlInjections.push(...stylesheetLinks);
}

// --- SINGLE PAGE APPLICATION BUILD ---

const devClientScript = `
<script type="module">
 // connect to ws server
 // reload on changes
 // 
 const ws = new WebSocket('ws://' + location.host + '/__hmr');
 window.VADER_DEV_MODE = true;
 ws.onmessage = (event) => {
   const msg = event.data;
   if (msg === 'reload') {
     console.log('[VaderJS] Reloading due to changes...');
     location.reload();
   }
 };
</script>
`;
 async function buildSPAHtml(
  isDev = false,
  importMap: Record<string, string> = {}
): Promise<void> {
  const importMapScript = `
<script type="importmap">
${JSON.stringify({ imports: importMap }, null, 2)}
</script>
`.trim();

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${config.app?.name ?? "Vader App"}</title>
  ${importMapScript}
  ${htmlInjections.join("\n")}
</head>
<body>
  <div id="app"></div>
  <script src="./index.js" type="module"></script>
  ${isDev ? devClientScript : ""}
</body>
</html>`;

  await fs.writeFile(path.join(DIST_DIR, "index.html"), html);
  logger.info(`Wrote dist/index.html with ${Object.keys(importMap).length} import map entries.`);
}

 async function buildRouteComponents(isDev: boolean): Promise<Record<string, string>> {
  const routeFiles = await findRouteFiles();
  const routeMap: Record<string, string> = {};

  if (routeFiles.length === 0) {
    logger.info("No route files found in src/pages or src/routes");
    return routeMap;
  }

  const routesDir = path.join(DIST_DIR, "routes");
  await fs.mkdir(routesDir, { recursive: true });

  for (const routeFile of routeFiles) {
    const relativePath = path.relative(PROJECT_ROOT, routeFile);
    let routePath = "/";

    if (relativePath.includes("src/pages/")) {
      routePath = "/" + relativePath
        .replace("src/pages/", "")
        .replace(/\/index\.(tsx|jsx)$/, "")
        .replace(/\.(tsx|jsx)$/, "")
        .replace(/\/$/, "");
    } else if (relativePath.includes("src/routes/")) {
      routePath = "/" + relativePath
        .replace("src/routes/", "")
        .replace(/\/index\.(tsx|jsx)$/, "")
        .replace(/\.(tsx|jsx)$/, "")
        .replace(/\/$/, "");
    }

    if (routePath === "/index") routePath = "/";

    const componentName = routePath === "/" ? "Home" :
      routePath.slice(1).split('/').map(part =>
        part.charAt(0).toUpperCase() + part.slice(1)
      ).join('');

    const outputFile = `${componentName}.js`;

   const result = await build({
      entrypoints: [routeFile],
      outdir: routesDir,
      naming: { entry: outputFile },
      target: "browser",
      format: "esm",
      bundle: true,
      splitting: false,
      minify: !isDev,
      sourcemap: isDev ? "inline" : "external",
      jsx: { runtime: "automatic", importSource: "vaderjs-native" },
      env: "inline",
      publicPath: "/",
      // 🟢 Add the plugin here too
      plugins: [publicAssetPlugin(), externalVaderPlugin()],
      external: ["vaderjs-native", "vaderjs-native/*"],
      metafile: true,
    });

    if (!result.success) {
      for (const log of result.logs) logger.error(String(log));
      throw new Error(`Failed to build route ${routePath}`);
    }

    routeMap[routePath] = `./routes/${outputFile}`;
  }

  return routeMap;
}

function externalVaderPlugin() {
  return {
    name: "external-vader",
    setup(build: any) {
      // Intercept any import starting with "vaderjs"
      build.onResolve({ filter: /^vaderjs/ }, (args: any) => {
        return { 
          path: args.path, 
          external: true 
        };
      });
    },
  };
}
 async function buildAppEntry(isDev: boolean): Promise<void> {
 const appFile = findAppFile();
  if (!appFile) throw new Error("Missing App.tsx/App.jsx in project root");

  const result = await build({
    entrypoints: [appFile],
    outdir: DIST_DIR,
    root: PROJECT_ROOT,
    target: "browser",
    format: "esm",
    bundle: true,
    splitting: true, // Keep this true
    minify: !isDev,
    sourcemap: isDev ? "inline" : "external",
    jsx: { runtime: "automatic", importSource: "vaderjs-native" },
    env: "inline",
    naming: { entry: "_App.js" },
    plugins: [publicAssetPlugin()],
    external: [
      "vaderjs-native", 
      "vaderjs-native/*",
      // 🟢 FORCE BUN TO LEAVE THESE DYNAMIC IMPORTS ALONE:
      "*.tsx", 
      "*.ts"
    ],
  });

  if (!result.success) {
    for (const log of result.logs) logger.error(String(log));
    throw new Error("App build failed.");
  }
}

  // 2. Emit the index.js shim that mounts App.
  const shim = `
import * as Vader from "vaderjs-native";
import App from "./_App.js";

const root = document.getElementById("app");
if (!root) throw new Error("#app container not found");

Vader.render(Vader.createElement(App, null), root);
`.trim();

  await fs.writeFile(path.join(DIST_DIR, "index.js"), shim, "utf8");
  logger.info("Wrote dist/index.js shim (mounts App via vaderjs-native)");
 
async function buildMainRuntime(isDev: boolean): Promise<void> {

}

 async function buildSPA(isDev: boolean): Promise<void> {
  logger.step("Building SPA");

  // 🟢 Capture the full import map from the runtime build
  const importMap = await buildVaderCore();

  // 1. Generate single HTML file using the exact map
  await buildSPAHtml(isDev, importMap);

  // 2. Build route components separately
  await buildRouteComponents(isDev);

  // 3. Build App component
  await buildAppEntry(isDev);

  // 4. Build main runtime that ties everything together
  await buildMainRuntime(isDev);
}
 async function buildMPA(isDev: boolean): Promise<void> {
  logger.step("Building MPA (Single page with all routes bundled)");

  const appFile = findAppFile();
  if (!appFile) {
    logger.warn("No App.tsx or App.jsx found for MPA mode.");
    return;
  }

  // 🟢 Capture the full import map
  const importMap = await buildVaderCore();
  await buildSPAHtml(isDev, importMap);

  if (isDev) {
    const options: BuildOptions = {
      absWorkingDir: PROJECT_ROOT,
      entryPoints: [appFile],
      outfile: path.join(DIST_DIR, "index.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      minify: false,
      sourcemap: "inline",
      jsxFactory: "Vader.createElement",
      jsxFragment: "Fragment",
      assetNames: "assets/[name]-[hash]",
      publicPath: "/",
      loader: {
        ".png": "file",
        ".svg": "file",
        ".txt": "text",
        ".json": "json",
      },
      external: ["vaderjs-native", "vaderjs-native/*"],
      plugins: [publicAssetPlugin()],
    };

    if (!mpaBuildContext) {
      mpaBuildContext = await createBuildContext(options);
    }
    await mpaBuildContext.rebuild();
    return;
  }

  // Production — Bun bundler path
  const result = await build({
    entrypoints: [appFile],
    outdir: DIST_DIR,
    target: "browser",
    format: "esm",
    bundle: true,
    splitting: false,
    minify: !isDev,
    sourcemap: isDev ? "inline" : "external",
    jsx: { runtime: "automatic", importSource: "vaderjs-native" },
    naming: { entry: "index.js" },
    plugins: [publicAssetPlugin()],
    external: ["vaderjs-native", "vaderjs-native/*"],
    metafile: true,
  });

  if (!result.success) {
    for (const log of result.logs) logger.error(String(log));
    throw new Error("MPA build failed");
  }
}

async function buildAppEntrypoints(isDev = false): Promise<void> {
  const appFile = findAppFile();

  if (!appFile) {
    logger.warn("No App.tsx or App.jsx found in project root.");
    return;
  }

  if (config.platforms?.web.build_type === "spa") {
    await buildSPA(isDev);
  } else {
    await buildMPA(isDev);
  }
}

// --- MAIN BUILD FUNCTION ---
export async function buildAll(isDev = false): Promise<void> {
  config = await loadConfig();
  process.env.VADER_DEV_MODE = isDev ? "true" : "false";
  htmlInjections = [];
  logger.info(`Starting VaderJS ${isDev ? 'development' : 'production'} build...`);
  const totalTime = performance.now();

  await runPluginHook("onBuildStart");

  // Clean dist directory only if not in dev mode or if it doesn't exist
  if (!isDev || !fsSync.existsSync(DIST_DIR)) {
    await fs.rm(DIST_DIR, { recursive: true, force: true });
    await fs.mkdir(DIST_DIR, { recursive: true });
  } else if (isDev) {
    // In dev mode, only clean if explicitly requested
    const needsClean = process.env.VADER_CLEAN === 'true';
    if (needsClean) {
      await fs.rm(DIST_DIR, { recursive: true, force: true });
      await fs.mkdir(DIST_DIR, { recursive: true });
    }
  }

  // Run build steps in optimal order with parallelization where possible
  const buildSteps = [
    ...(config.platforms?.web.build_type === "spa"
      ? [ 
        { name: "Building App Source (/src)", fn: buildSrc },
      ]
      : []),
    { name: "Copying Public Assets", fn: copyPublicAssets },
    { name: "Building Global Styles", fn: () => buildStyles(isDev) },
    { name: "Building App Entrypoints", fn: () => buildAppEntrypoints(isDev) },
  ];

  for (const step of buildSteps) {
    await timedStep(step.name, step.fn);
  }

  await runPluginHook("onBuildFinish");

  // Cache cleanup for old entries
  if (buildCache.size > 1000) {
    const keys = Array.from(buildCache.keys()).slice(0, 500);
    for (const key of keys) {
      buildCache.delete(key);
    }
  }

  const duration = (performance.now() - totalTime).toFixed(2);
  logger.success(`Build completed in ${duration}ms. Output in ${DIST_DIR}`);
}

export async function disposeDevBuildContext(): Promise<void> {
  if (!mpaBuildContext) return;
  const context = mpaBuildContext;
  mpaBuildContext = null;
  await context.dispose();
}

export async function stopDevPlugins(): Promise<void> {
  await runPluginHook("onWatchStop");
}

// --- SCRIPT ENTRYPOINT ---
async function main(): Promise<void> {
  // Banner
  console.log(`${colors.magenta}
    __     __  ____   ____   _______  __
   |  |   /  |/ __ \\ / __ \\ / ____/ |/ /
   |  |  /   / / / // /_/ // /___   |   / 
   |  | /   / /_/ / \\____// /___  /   |  
   |____/____/_____/     /_____/ |_| |_|
  ${colors.reset}`);

  const command = process.argv[2];
  const arg = process.argv[3];

  // Set global flags
  globalThis.isDev = command?.includes('dev') || false;
  globalThis.isBuildingForWindows = command?.includes('windows') || false;

  // Commands that don't require config
  if (command === "init") {
    await initProject(arg);
    return;
  }

  // Load config for runtime commands
  config = await loadConfig();
  config.port = config.port || 3000;

  // Command router
  const commandHandlers: Record<string, () => Promise<void>> = {
    'add': async () => {
      if (!arg) {
        logger.error("Please specify a plugin to add.");
        process.exit(1);
      }
      await addPlugin(arg);
    },
    'list_plugins': async () => {
      await listPlugins();
    },
    'remove': async () => {
      if (!arg) {
        logger.error("Please specify a plugin to remove.");
        process.exit(1);
      }
      await removePlugin(arg);
    },
    'dev': async () => {
      globalThis.isDev = true;
      await runDevServer();
    },
    'android:dev': async () => {
      await buildAll(true);
      await androidDev();
    },
    'android:build': async () => {
      await buildAll(false);
      await buildAndroid(false);
      logger.success("Android build completed 🚀");
    },
    'windows:dev': async () => {
      await buildAll(true);
      await buildWindows(true);
      await runDevServer();
      await openWinApp();
    },
    'windows:build': async () => {
      await buildAll(false);
      await buildWindows(false);
      logger.success("Windows build completed 🚀");
    },
    'linux:dev': async () => {
      await buildAll(true);
      const devBinary = await linuxBuild(true);
      await runDevServer({ build: false });
      openLinuxApp(devBinary, config.server.port || 3000);
    },
    'linux:build': async () => {
      await buildAll(false);
      await linuxBuild(isDev);
      logger.success("Linux build completed 🚀");
    },
    'build': async () => {
      await buildAll(false);
    },
    'serve': async () => {
      await buildAll(false);
      await runProdServer();
    }
  };

  if (command && command in commandHandlers) {
    await commandHandlers[command]();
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
  list_plugins   List currently installed Vaderjs plugins
  android:dev    Start Android development
  android:build  Build Android app
  windows:dev    Start Windows development
  windows:build  Build Windows app
  linux:dev      Start Linux development
  linux:build    Build Linux packages
    `.trim());
    process.exit(1);
  }
}

// Stub functions for plugin management
async function addPlugin(pluginName: string): Promise<void> {
  logger.info(`Adding plugin: ${pluginName}`);
  // TODO: Implement plugin addition
  logger.warn("Plugin addition not yet implemented");
}

async function removePlugin(pluginName: string): Promise<void> {
  logger.info(`Removing plugin: ${pluginName}`);
  // TODO: Implement plugin removal
  logger.warn("Plugin removal not yet implemented");
}

async function listPlugins(): Promise<void> {
  logger.info("Currently installed plugins:");
  if (config.plugins && config.plugins.length > 0) {
    config.plugins.forEach((plugin, index) => {
      logger.info(`  ${index + 1}. ${plugin.name || 'Unnamed plugin'}`);
    });
  } else {
    logger.info("  No plugins installed.");
  }
}

// Error handling
process.on("unhandledRejection", (err) => {
  logger.error("Unhandled Promise rejection:", err);
});

process.on("uncaughtException", (err) => {
  logger.error("Uncaught Exception:", err);
  process.exit(1);
});

// Start the application
if (require.main === module) {
  main().catch(err => {
    logger.error("An unexpected error occurred:", err);
    process.exit(1);
  });
}

export default { buildAll, loadConfig, defineConfig };
