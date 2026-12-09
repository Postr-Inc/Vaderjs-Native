import fs from "fs/promises";
import path from "path";
import { logger } from "../logger";
import type { Config } from "../../config";

const NPM_PACKAGE = "vaderjs-native";

export interface VaderLock {
  binaryVersion: string;
  platform: "windows" | "linux" | "android" | "darwin";
  vaderjsNative?: string;
  lockedAt: string;
}

export function lockPath(projectRoot: string): string {
  return path.join(projectRoot, "vader.lock.json");
}

export async function readVaderLock(projectRoot: string): Promise<VaderLock | null> {
  try {
    return JSON.parse(await fs.readFile(lockPath(projectRoot), "utf8"));
  } catch {
    return null;
  }
}

export async function writeVaderLock(
  projectRoot: string,
  version: string,
  platform: string
): Promise<void> {
  const pkg = await readProjectPkg(projectRoot);
  const lock: VaderLock = {
    binaryVersion: version,
    platform: platform as VaderLock["platform"],
    vaderjsNative:
      pkg?.dependencies?.[NPM_PACKAGE] ?? pkg?.devDependencies?.[NPM_PACKAGE] ?? undefined,
    lockedAt: new Date().toISOString(),
  };
  await fs.writeFile(lockPath(projectRoot), JSON.stringify(lock, null, 2) + "\n", "utf8");
  logger.info(`Wrote ${path.basename(lockPath(projectRoot))} (binaryVersion = ${version})`);
}

export async function readProjectPkg(projectRoot: string): Promise<any | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(projectRoot, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

export async function readPinnedVersion(projectRoot: string): Promise<string | undefined> {
  const pkg = await readProjectPkg(projectRoot);
  return pkg?.binaryVersion as string | undefined;
}

export async function pinBinaryVersion(
  projectRoot: string,
  version: string,
  fetchAll: () => Promise<{ tag: string }[]>
): Promise<void> {
  const all = await fetchAll();
  if (!all.some((r) => r.tag === version)) {
    throw new Error(
      `Cannot pin to ${version}: not found in releases. Latest is ${all[0]?.tag ?? "unknown"}.`
    );
  }

  const pkgPath = path.join(projectRoot, "package.json");
  const raw = await fs.readFile(pkgPath, "utf8");
  const pkg = JSON.parse(raw);
  pkg.binaryVersion = version;

  const indentMatch = raw.match(/^[ \t]+/m);
  const indent = indentMatch ? indentMatch[0] : "  ";
  const trailingNewline = raw.endsWith("\n") ? "\n" : "";

  await fs.writeFile(
    pkgPath,
    JSON.stringify(pkg, null, indent) + trailingNewline,
    "utf8"
  );
  logger.success(`Pinned binaryVersion = ${version} in package.json`);
  logger.info("Commit this change to share the pin with your team.");
}

export async function unpinBinaryVersion(projectRoot: string): Promise<void> {
  const pkgPath = path.join(projectRoot, "package.json");
  const raw = await fs.readFile(pkgPath, "utf8");
  const pkg = JSON.parse(raw);
  if (!("binaryVersion" in pkg)) {
    logger.info("No binaryVersion field to remove.");
    return;
  }
  delete pkg.binaryVersion;
  const indentMatch = raw.match(/^[ \t]+/m);
  const indent = indentMatch ? indentMatch[0] : "  ";
  const trailingNewline = raw.endsWith("\n") ? "\n" : "";
  await fs.writeFile(pkgPath, JSON.stringify(pkg, null, indent) + trailingNewline, "utf8");
  logger.success("Removed binaryVersion pin (now floating to latest).");
}