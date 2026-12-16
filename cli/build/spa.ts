import { build } from "bun";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { logger } from "../logger";
import { publicAssetPlugin, externalVaderPlugin } from "./plugins.ts";

export async function buildVaderCore(opts: {
  vaderSrcPath: string;
  distDir: string;
  isDev: boolean;
}): Promise<Record<string, string>> {
  if (!fsSync.existsSync(opts.vaderSrcPath)) {
    throw new Error(`Missing vaderjs dependency at ${opts.vaderSrcPath}`);
  }

  const outDir = path.join(opts.distDir, "src", "vader");
  if (fsSync.existsSync(outDir)) await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });

  const result = await build({
    entrypoints: [opts.vaderSrcPath],
    outdir: outDir,
    target: "browser",
    format: "esm",
    bundle: true,
    splitting: true,
    minify: false,
    sourcemap: "external",
    jsx: { runtime: "automatic", importSource: "vaderjs-native" },
    naming: { entry: "[name]-[hash].js", chunk: "[name]-[hash].js" },
    define: {
      "process.env.NODE_ENV": JSON.stringify(opts.isDev ? "development" : "production"),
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

  const entryFile = path.basename(entry.path);
  const importMap: Record<string, string> = {
    "vaderjs-native": `./src/vader/${entryFile}`,
    vaderjs: `./src/vader/${entryFile}`,
    "vaderjs-native/": "./src/vader/",
    "vaderjs/": "./src/vader/",
  };
  for (const chunk of chunks) {
    const base = path.basename(chunk.path);
    const mod = base.split("-")[0];
    importMap[`vaderjs-native/${mod}`] = `./src/vader/${base}`;
    importMap[`vaderjs/${mod}`] = `./src/vader/${base}`;
  }

  logger.info(`✅ VaderJS runtime split into ${chunks.length} chunk(s).`);
  return importMap;
}

export async function buildSPAHtml(opts: {
  distDir: string;
  isDev: boolean;
  importMap: Record<string, string>;
  appName: string;
  htmlInjections: string[];
}): Promise<void> {
  const importMapScript = `
<script type="importmap">
${JSON.stringify({ imports: opts.importMap }, null, 2)}
</script>`.trim();

  const devScript = opts.isDev
    ? `
<script type="module">
 const ws = new WebSocket('ws://' + location.host + '/__hmr');
 window.VADER_DEV_MODE = true;
 ws.onmessage = (e) => { if (e.data === 'reload') location.reload(); };
</script>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta
    name="viewport"
    content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover"
  />
  <meta name="color-scheme" content="dark" />
  <meta name="theme-color" content="#080b12" />
  <title>${opts.appName}</title>
  <style>
    /* Paint the WebView dark BEFORE the JS module loads — kills the white flash */
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #080b12;
      overflow: hidden;
      overscroll-behavior: none;
      -webkit-text-size-adjust: 100%;
    }
    #app {
      width: 100%;
      height: 100%;
      background: #080b12;
    }
  </style>
  ${importMapScript}
  ${opts.htmlInjections.join("\n")}
</head>
<body>
  <div id="app"></div>
  <script src="./index.js" type="module"></script>
  ${devScript}
</body>
</html>`;

  await fs.writeFile(path.join(opts.distDir, "index.html"), html);
  logger.info(`Wrote dist/index.html with ${Object.keys(opts.importMap).length} import map entries.`);
}

export async function buildRouteComponents(opts: {
  projectRoot: string;
  distDir: string;
  isDev: boolean;
  publicDir: string;
}): Promise<Record<string, string>> {
  const routeFiles: string[] = [];
  for (const dir of [
    path.join(opts.projectRoot, "src", "pages"),
    path.join(opts.projectRoot, "src", "routes"),
  ]) {
    if (fsSync.existsSync(dir)) await collect(dir, routeFiles);
  }

  const routeMap: Record<string, string> = {};
  if (routeFiles.length === 0) return routeMap;

  const routesDir = path.join(opts.distDir, "routes");
  await fs.mkdir(routesDir, { recursive: true });

  for (const routeFile of routeFiles) {
    const rel = path.relative(opts.projectRoot, routeFile);
    let routePath = "/";
    if (rel.includes("src/pages/")) {
      routePath = "/" + rel.replace("src/pages/", "").replace(/\/index\.(tsx|jsx)$/, "").replace(/\.(tsx|jsx)$/, "").replace(/\/$/, "");
    } else if (rel.includes("src/routes/")) {
      routePath = "/" + rel.replace("src/routes/", "").replace(/\/index\.(tsx|jsx)$/, "").replace(/\.(tsx|jsx)$/, "").replace(/\/$/, "");
    }
    if (routePath === "/index") routePath = "/";
    const name = routePath === "/" ? "Home" : routePath.slice(1).split("/").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
    const outputFile = `${name}.js`;

    const result = await build({
      entrypoints: [routeFile],
      outdir: routesDir,
      naming: { entry: outputFile },
      target: "browser",
      format: "esm",
      bundle: true,
      splitting: false,
      minify: !opts.isDev,
      sourcemap: opts.isDev ? "inline" : "external",
      jsx: { runtime: "automatic", importSource: "vaderjs-native" },
      env: "inline",
      publicPath: "/",
      plugins: [publicAssetPlugin(opts.publicDir), externalVaderPlugin()],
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

async function collect(dir: string, routes: string[]): Promise<void> {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await collect(full, routes);
    else if ((entry.name.endsWith(".tsx") || entry.name.endsWith(".jsx")) && !entry.name.includes(".layout.") && !entry.name.includes(".component.")) {
      routes.push(full);
    }
  }
}

export async function buildAppEntry(opts: {
  projectRoot: string;
  distDir: string;
  isDev: boolean;
  publicDir: string;
  appFile: string;
}): Promise<void> {
  const result = await build({
    entrypoints: [opts.appFile],
    outdir: opts.distDir,
    root: opts.projectRoot,
    target: "browser",
    format: "esm",
    bundle: true,
    splitting: true,
    minify: !opts.isDev,
    sourcemap: opts.isDev ? "inline" : "external",
    jsx: { runtime: "automatic", importSource: "vaderjs-native" },
    env: "inline",
    naming: { entry: "_App.js" },
    plugins: [publicAssetPlugin(opts.publicDir)],
    external: ["vaderjs-native", "vaderjs-native/*", "*.tsx", "*.ts"],
  });
  if (!result.success) {
    for (const log of result.logs) logger.error(String(log));
    throw new Error("App build failed.");
  }

  const shim = `
import * as Vader from "vaderjs-native";
import App from "./_App.js";
const root = document.getElementById("app");
if (!root) throw new Error("#app container not found");
Vader.render(Vader.createElement(App, null), root);
`.trim();

  await fs.writeFile(path.join(opts.distDir, "index.js"), shim, "utf8");
  logger.info("Wrote dist/index.js shim.");
}