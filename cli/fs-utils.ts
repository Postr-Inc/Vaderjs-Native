import fs from "fs/promises";
import path from "path";

export const buildCache = new Map<string, { mtime: number; hash: string }>();

export async function getFileHash(filepath: string): Promise<string> {
  const content = await fs.readFile(filepath);
  return Bun.hash(content).toString(16);
}

export async function needsRebuild(sourcePath: string, destPath: string): Promise<boolean> {
  try {
    const [sourceStat, destStat] = await Promise.all([
      fs.stat(sourcePath),
      fs.stat(destPath).catch(() => null),
    ]);
    if (!destStat) return true;

    const cacheKey = `${sourcePath}:${destPath}`;
    const cached = buildCache.get(cacheKey);
    if (cached && cached.mtime === sourceStat.mtimeMs) return false;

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

export async function parallelForEach<T>(
  items: T[],
  callback: (item: T, index: number) => Promise<void>,
  concurrency = 4
): Promise<void> {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    chunks.push(items.slice(i, i + concurrency));
  }
  for (const chunk of chunks) {
    await Promise.all(chunk.map((item, index) => callback(item, index)));
  }
}

export async function copyIfNeeded(src: string, dest: string): Promise<void> {
  const cacheKey = `copy-${src}`;
  const stat = await fs.stat(src).catch(() => null);
  if (!stat) return;

  const cached = buildCache.get(cacheKey);
  if (cached && cached.mtime === stat.mtimeMs) return;

  await fs.copyFile(src, dest);
  buildCache.set(cacheKey, { mtime: stat.mtimeMs, hash: await getFileHash(src) });
}

export function findAppFile(projectRoot: string): string | null {
  const candidates = ["App.tsx", "App.jsx", "App.ts", "App.js"];
  for (const name of candidates) {
    const p = path.join(projectRoot, name);
    if (require("fs").existsSync(p)) return p;
  }
  return null;
}