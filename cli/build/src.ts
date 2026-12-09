import { build } from "bun";
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { logger } from "../logger";
import { parallelForEach } from "../fs-utils";
import { publicAssetPlugin } from "./plugins";

function patchHooksUsage(code: string): string {
  return code.replace(
    /import\s+{[^}]*use(State|Effect|Memo|Navigation)[^}]*}\s+from\s+['"]vaderjs['"];?\n?/g,
    ""
  );
}

async function preprocessSources(srcDir: string, tempDir: string): Promise<void> {
  await fs.mkdir(tempDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });

  await parallelForEach(entries, async (entry) => {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(tempDir, entry.name);

    if (entry.isDirectory()) await preprocessSources(src, dest);
    else if (/\.(tsx|jsx|ts|js)$/.test(entry.name)) {
      const content = await fs.readFile(src, "utf8");
      await fs.writeFile(dest, patchHooksUsage(content));
    } else {
      await fs.copyFile(src, dest);
    }
  });
}

export async function buildSrc(opts: {
  srcDir: string;
  tempSrcDir: string;
  distDir: string;
  publicDir: string;
}): Promise<void> {
  if (!fsSync.existsSync(opts.srcDir)) return;
  if (fsSync.existsSync(opts.tempSrcDir)) {
    await fs.rm(opts.tempSrcDir, { recursive: true, force: true });
  }

  await preprocessSources(opts.srcDir, opts.tempSrcDir);

  const entrypoints: string[] = [];
  function collect(dir: string): void {
    for (const item of fsSync.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) collect(full);
      else if (/\.(ts|tsx|js|jsx)$/.test(item.name)) entrypoints.push(full);
    }
  }
  collect(opts.tempSrcDir);

  if (entrypoints.length === 0) {
    logger.info("No source files found in /src to build.");
    return;
  }

  const outDir = path.join(opts.distDir, "src");
  await fs.mkdir(outDir, { recursive: true });

  const CHUNK_SIZE = 10;
  for (let i = 0; i < entrypoints.length; i += CHUNK_SIZE) {
    const chunk = entrypoints.slice(i, i + CHUNK_SIZE);
    const result = await build({
      entrypoints: chunk,
      outdir: outDir,
      root: opts.tempSrcDir,
      naming: { entry: "[dir]/[name].js" },
      target: "browser",
      format: "esm",
      bundle: true,
      splitting: false,
      sourcemap: "external",
      minify: false,
      jsx: { runtime: "automatic", importSource: "vaderjs-native" },
      env: "inline",
      publicPath: "/",
      loader: { ".png": "file", ".svg": "file", ".txt": "text", ".json": "json" },
      external: ["vaderjs-native", "vaderjs-native/*"],
      plugins: [publicAssetPlugin(opts.publicDir)],
      metafile: true,
    });
    if (!result.success) {
      for (const log of result.logs) logger.error(String(log));
      throw new Error(`Failed to build /src chunk ${i / CHUNK_SIZE + 1}`);
    }
  }
}