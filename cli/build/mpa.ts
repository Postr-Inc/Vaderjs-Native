import { build } from "bun";
import fs from "fs/promises";
import path from "path";
import { context as createBuildContext, type BuildOptions } from "esbuild";
import { logger } from "../logger";
import { publicAssetPlugin } from "./plugins";
import { buildVaderCore, buildSPAHtml } from "./spa";

let mpaBuildContext: Awaited<ReturnType<typeof createBuildContext>> | null = null;

export async function buildMPA(opts: {
  projectRoot: string;
  distDir: string;
  publicDir: string;
  vaderSrcPath: string;
  appName: string;
  appFile: string;
  isDev: boolean;
  htmlInjections: string[];
}): Promise<void> {
  logger.step("Building MPA");
  const importMap = await buildVaderCore({
    vaderSrcPath: opts.vaderSrcPath,
    distDir: opts.distDir,
    isDev: opts.isDev,
  });
  await buildSPAHtml({
    distDir: opts.distDir,
    isDev: opts.isDev,
    importMap,
    appName: opts.appName,
    htmlInjections: opts.htmlInjections,
  });

  if (opts.isDev) {
    const options: BuildOptions = {
      absWorkingDir: opts.projectRoot,
      entryPoints: [opts.appFile],
      outfile: path.join(opts.distDir, "index.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      minify: false,
      sourcemap: "inline",
      jsxFactory: "Vader.createElement",
      jsxFragment: "Fragment",
      assetNames: "assets/[name]-[hash]",
      publicPath: "/",
      loader: { ".png": "file", ".svg": "file", ".txt": "text", ".json": "json" },
      external: ["vaderjs-native", "vaderjs-native/*"],
      plugins: [publicAssetPlugin(opts.publicDir)],
    };
    if (!mpaBuildContext) mpaBuildContext = await createBuildContext(options);
    await mpaBuildContext.rebuild();
    return;
  }

  const result = await build({
    entrypoints: [opts.appFile],
    outdir: opts.distDir,
    target: "browser",
    format: "esm",
    bundle: true,
    splitting: false,
    minify: !opts.isDev,
    sourcemap: opts.isDev ? "inline" : "external",
    jsx: { runtime: "automatic", importSource: "vaderjs-native" },
    naming: { entry: "index.js" },
    plugins: [publicAssetPlugin(opts.publicDir)],
    external: ["vaderjs-native", "vaderjs-native/*"],
    metafile: true,
  });
  if (!result.success) {
    for (const log of result.logs) logger.error(String(log));
    throw new Error("MPA build failed");
  }
}

export async function disposeMpaContext(): Promise<void> {
  if (!mpaBuildContext) return;
  const ctx = mpaBuildContext;
  mpaBuildContext = null;
  await ctx.dispose();
}