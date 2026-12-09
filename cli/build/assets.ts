import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { parallelForEach, copyIfNeeded } from "../fs-utils";

export async function copyPublicAssets(publicDir: string, distDir: string): Promise<void> {
  if (!fsSync.existsSync(publicDir)) return;
  await fs.mkdir(distDir, { recursive: true });
  const items = await fs.readdir(publicDir, { withFileTypes: true });

  await parallelForEach(items, async (item) => {
    const src = path.join(publicDir, item.name);
    const dest = path.join(distDir, item.name);
    if (item.isDirectory()) await copyRecursive(src, dest);
    else await copyIfNeeded(src, dest);
  });
}

async function copyRecursive(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const items = await fs.readdir(srcDir, { withFileTypes: true });
  await parallelForEach(items, async (item) => {
    const src = path.join(srcDir, item.name);
    const dest = path.join(destDir, item.name);
    if (item.isDirectory()) await copyRecursive(src, dest);
    else await copyIfNeeded(src, dest);
  });
}