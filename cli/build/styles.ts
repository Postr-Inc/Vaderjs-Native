import { build } from "bun";
import fs from "fs/promises";
import path from "path";
import { logger } from "../logger";
import type { Config } from "../../config";

export async function buildStyles(opts: {
  projectRoot: string;
  distDir: string;
  config: Config;
  isDev: boolean;
  htmlInjections: string[];
}): Promise<void> {
  const styleFiles = opts.config.importCSS?.files ?? [];
  if (styleFiles.length === 0) {
    logger.info("No global styles configured.");
    return;
  }

  const stylesDir = path.join(opts.distDir, "styles");
  await fs.mkdir(stylesDir, { recursive: true });

  logger.step("Building global styles");
  logger.info(`Loaded global styles: ${JSON.stringify(styleFiles)}`);

  const links: string[] = [];

  for (const [index, configuredFile] of styleFiles.entries()) {
    const sourcePath = path.resolve(opts.projectRoot, configuredFile);
    const stat = await fs.stat(sourcePath).catch(() => null);
    if (!stat?.isFile()) throw new Error(`Configured stylesheet not found: ${configuredFile}`);
    if (!/\.css$/i.test(sourcePath)) throw new Error(`Global style entrypoint must be a CSS file: ${configuredFile}`);

    const relativeName = path
      .relative(opts.projectRoot, sourcePath)
      .replace(/\.[^.]+$/, "")
      .split(path.sep)
      .join("-")
      .replace(/[^a-zA-Z0-9_-]/g, "-");

    const outputName = `${index}-${relativeName || "global"}.css`;

    const result = await build({
      entrypoints: [sourcePath],
      outdir: stylesDir,
      naming: { entry: outputName, asset: "assets/[name]-[hash].[ext]" },
      bundle: true,
      target: "browser",
      minify: !opts.isDev,
      sourcemap: opts.isDev ? "external" : false,
      publicPath: "",
      loader: {
        ".png": "file", ".jpg": "file", ".jpeg": "file", ".gif": "file",
        ".webp": "file", ".svg": "file", ".woff": "file", ".woff2": "file",
        ".ttf": "file", ".otf": "file", ".eot": "file",
      },
    });

    if (!result.success) {
      const details = result.logs?.map((l: any) => l.message).join("\n");
      throw new Error(`Failed to build stylesheet ${configuredFile}${details ? `:\n${details}` : ""}`);
    }

    links.push(`<link rel="stylesheet" href="./styles/${outputName}">`);
    logger.success(`Built stylesheet: ${configuredFile}`);
  }

  opts.htmlInjections.push(...links);
}