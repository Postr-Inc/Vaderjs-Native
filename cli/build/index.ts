import fs from "fs/promises";
import fsSync from "fs";
import { logger, timedStep } from "../logger";
import { buildCache, findAppFile } from "../fs-utils";
import { buildSrc } from "./src";
import { copyPublicAssets } from "./assets";
import { buildStyles } from "./styles";
import {
  buildVaderCore,
  buildSPAHtml,
  buildRouteComponents,
  buildAppEntry,
} from "./spa";
import { buildMPA } from "./mpa";
import { disposeMpaContext } from "./mpa";
import { runPluginHook, type VaderAPI } from "../config/plugins";
import type { Config } from "../../config";

export interface BuildOpts {
  projectRoot: string;
  distDir: string;
  publicDir: string;
  srcDir: string;
  tempSrcDir: string;
  vaderSrcPath: string;
  isDev: boolean;
  config: Config;
  api: VaderAPI;
  /** Shared array that plugins push into via api.injectHTML(). */
  htmlInjections: string[];
}

export async function buildAll(opts: BuildOpts): Promise<void> {
  const { config, isDev, distDir } = opts;
  logger.info(`Starting VaderJS ${isDev ? "development" : "production"} build...`);
  const start = performance.now();

  await runPluginHook(config, opts.api, "onBuildStart");

  // Reset only internal injection slots we own; leave plugin-injected HTML alone
  // (plugin html is owned by the caller's array and appended below).
  const internalInjections: string[] = [];

  if (!isDev || !fsSync.existsSync(distDir)) {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.mkdir(distDir, { recursive: true });
  } else if (process.env.VADER_CLEAN === "true") {
    await fs.rm(distDir, { recursive: true, force: true });
    await fs.mkdir(distDir, { recursive: true });
  }

  const steps: Array<{ name: string; fn: () => Promise<void> }> = [];

  if (config.platforms?.web.build_type === "spa") {
    steps.push({
      name: "Building App Source (/src)",
      fn: () =>
        buildSrc({
          srcDir: opts.srcDir,
          tempSrcDir: opts.tempSrcDir,
          distDir,
          publicDir: opts.publicDir,
        }),
    });
  }

  steps.push({
    name: "Copying Public Assets",
    fn: () => copyPublicAssets(opts.publicDir, distDir),
  });

  steps.push({
    name: "Building Global Styles",
    fn: () =>
      buildStyles({
        projectRoot: opts.projectRoot,
        distDir,
        config,
        isDev,
        htmlInjections: internalInjections,
      }),
  });

  steps.push({
    name: "Building App Entrypoints",
    fn: () =>
      buildAppEntrypoints({
        ...opts,
        // Combined: plugin HTML first, then internal (stylesheet links etc.)
        htmlInjections: [...opts.htmlInjections, ...internalInjections],
      }),
  });

  for (const step of steps) await timedStep(step.name, step.fn);

  await runPluginHook(config, opts.api, "onBuildFinish");

  if (buildCache.size > 1000) {
    for (const key of Array.from(buildCache.keys()).slice(0, 500)) buildCache.delete(key);
  }

  logger.success(
    `Build completed in ${(performance.now() - start).toFixed(2)}ms. Output in ${distDir}`
  );
}

async function buildAppEntrypoints(
  opts: BuildOpts & { htmlInjections: string[] }
): Promise<void> {
  const appFile = findAppFile(opts.projectRoot);
  if (!appFile) {
    logger.warn("No App.tsx/App.jsx in project root.");
    return;
  }

  if (opts.config.platforms?.web.build_type === "spa") {
    logger.step("Building SPA");
    const importMap = await buildVaderCore({
      vaderSrcPath: opts.vaderSrcPath,
      distDir: opts.distDir,
      isDev: opts.isDev,
    });
    await buildSPAHtml({
      distDir: opts.distDir,
      isDev: opts.isDev,
      importMap,
      appName: opts.config.app?.name ?? "Vader App",
      htmlInjections: opts.htmlInjections,
    });
    await buildRouteComponents({
      projectRoot: opts.projectRoot,
      distDir: opts.distDir,
      isDev: opts.isDev,
      publicDir: opts.publicDir,
    });
    await buildAppEntry({
      projectRoot: opts.projectRoot,
      distDir: opts.distDir,
      isDev: opts.isDev,
      publicDir: opts.publicDir,
      appFile,
    });
  } else {
    await buildMPA({
      projectRoot: opts.projectRoot,
      distDir: opts.distDir,
      publicDir: opts.publicDir,
      vaderSrcPath: opts.vaderSrcPath,
      appName: opts.config.app?.name ?? "Vader App",
      appFile,
      isDev: opts.isDev,
      htmlInjections: opts.htmlInjections,
    });
  }
}

/** Called by the dev server when the watcher stops. */
export async function stopDevPlugins(
  config: Config,
  api: VaderAPI
): Promise<void> {
  await runPluginHook(config, api, "onWatchStop");
}

export { disposeMpaContext };