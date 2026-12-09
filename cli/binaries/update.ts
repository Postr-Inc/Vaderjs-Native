import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { logger } from "../logger";
import {
  getBinariesCacheDir,
  getManifestPath,
  getVaderCacheDir,
} from "../cache";
import {
  fetchBinary as fetchPlatformTemplate,
  fetchLatestRelease,
  fetchAllReleases,
  type RemoteRelease,
} from "./fetch";
import { confirm, confirmWithLink, formatAge } from "./prompt";
import {
  readVaderLock,
  writeVaderLock,
  readPinnedVersion,
  pinBinaryVersion,
  unpinBinaryVersion,
} from "./lock";

const NPM_PACKAGE = "vaderjs-native";

export type BuildTarget = "windows" | "linux" | "android";

export interface LocalBinaryManifest {
  binaries: Partial<Record<BuildTarget, {
    version: string;
    path: string;
  }>>;
}

export interface EnsuredBinary {
  path: string;
  version: string;
  platform: BuildTarget;
}

export type BinaryStatus =
  | {
      state: "ready";
      version: string;
      path: string;
      source: "pin" | "lock" | "latest";
    }
  | {
      state: "stale";
      localVersion: string | null;
      targetVersion: string;
      source: "pin" | "lock" | "latest";
    }
  | {
      state: "missing";
      targetVersion: string;
      source: "pin" | "lock" | "latest";
    };

// ─── manifest ────────────────────────────────────────────────────────────────

async function readLocalBinaryManifest(): Promise<LocalBinaryManifest> {
  try {
    const data = JSON.parse(await fs.readFile(getManifestPath(), "utf8"));

    // Backward compatibility with the old single-binary manifest
    if (data.version && data.path) {
      const platform = path.basename(data.path) as BuildTarget;

      return {
        binaries: {
          [platform]: {
            version: data.version,
            path: data.path,
          },
        },
      };
    }

    return data;
  } catch {
    return { binaries: {} };
  }
}

 

async function writeLocalBinaryManifest(
  manifest: LocalBinaryManifest
): Promise<void> {
  await fs.mkdir(getVaderCacheDir(), { recursive: true });
  await fs.writeFile(
    getManifestPath(),
    JSON.stringify(manifest, null, 2)
  );
}

function manifestPlatform(m: LocalBinaryManifest): string {  
  return path.basename(m.path);
}

// ─── install ─────────────────────────────────────────────────────────────────

 export async function installBinary(
  version: string,
  platform: BuildTarget
): Promise<string> {
  const versionDir = path.join(getBinariesCacheDir(), version, platform);

  await fs.rm(versionDir, { recursive: true, force: true }).catch(() => {});

  const dir = await fetchPlatformTemplate(platform, version);

  const manifest = await readLocalBinaryManifest();

  manifest.binaries[platform] = {
    version,
    path: dir,
  };

  await writeLocalBinaryManifest(manifest);

  logger.success(`Binary ${version} (${platform}) installed`);

  return dir;
}

// ─── status ──────────────────────────────────────────────────────────────────

export async function checkBinaryStatus(
  projectRoot: string,
  platform: BuildTarget
): Promise<BinaryStatus> {
  const installed = await readLocalBinaryManifest(); 
  const pin = await readPinnedVersion(projectRoot);
  const lock = await readVaderLock(projectRoot); 
  const installedForThisPlatform = installed.binaries[platform] ?? null;
  const lockedVersion =
    lock && lock.binaries && lock.binaries[platform]
      ? lock.binaries[platform]!.version
      : undefined;

  let target: string;
  let source: "pin" | "lock" | "latest";

  if (pin) {
    target = pin;
    source = "pin";
  } else if (lockedVersion) {
    target = lockedVersion;
    source = "lock";
  } else {
    try {
      target = (await fetchLatestRelease({ includePrerelease: true })).tag;
    } catch (e) {
      if (
        installedForThisPlatform &&
        fsSync.existsSync(installedForThisPlatform.path)
      ) {
        logger.warn(
          `Could not check for updates: ${String(e)}; using local ${installedForThisPlatform.version}`
        );
        return {
          state: "ready",
          version: installedForThisPlatform.version,
          path: installedForThisPlatform.path,
          source: "lock",
        };
      }
      throw new Error(
        `No local binary and remote is unreachable: ${String(e)}`
      );
    }
    source = "latest";
  }

  if (
    installedForThisPlatform &&
    installedForThisPlatform.version === target &&
    fsSync.existsSync(installedForThisPlatform.path)
  ) {
    return {
      state: "ready",
      version: installedForThisPlatform.version,
      path: installedForThisPlatform.path,
      source,
    };
  }
  if (installedForThisPlatform) {
    return {
      state: "stale",
      localVersion: installedForThisPlatform.version,
      targetVersion: target,
      source,
    };
  }
  return { state: "missing", targetVersion: target, source };
}

// ─── ensure ──────────────────────────────────────────────────────────────────

export async function ensureBinary(
  projectRoot: string,
  platform: BuildTarget,
  opts: { auto?: boolean } = {}
): Promise<EnsuredBinary> {
  const status = await checkBinaryStatus(projectRoot, platform); 
  switch (status.state) {
    case "ready": {
      const lock = await readVaderLock(projectRoot);
      const lockedVersion = lock?.binaries?.[platform]?.version ?? undefined;
      if (lockedVersion !== status.version) {
        await writeVaderLock(projectRoot, status.version, platform);
      }
      if (status.source !== "pin") {
        await maybeOfferUpdate(projectRoot, platform, status.version, opts.auto);
      }
      return { path: status.path, version: status.version, platform };
    }

    case "stale": {
      if (status.source === "pin") {
        logger.info(
          `Project pins binary ${status.targetVersion} for ${platform}; installing...`
        );
        const p = await installBinary(status.targetVersion, platform);
        await writeVaderLock(projectRoot, status.targetVersion, platform);
        return { path: p, version: status.targetVersion, platform };
      }

      if (status.source === "lock") {
        const newer = await maybeRemoteNewerThan(status.targetVersion);
        if (newer && !opts.auto) {
          const yes = await confirm(
            `Binary ${newer} is available (project locked at ${status.targetVersion} for ${platform}). Update?`
          );
          if (yes) {
            const p = await installBinary(newer, platform);
            await writeVaderLock(projectRoot, newer, platform);
            return { path: p, version: newer, platform };
          }
        }
        const p = await installBinary(status.targetVersion, platform);
        await writeVaderLock(projectRoot, status.targetVersion, platform);
        return { path: p, version: status.targetVersion, platform };
      }

      const p = await installBinary(status.targetVersion, platform);
      await writeVaderLock(projectRoot, status.targetVersion, platform);
      return { path: p, version: status.targetVersion, platform };
    }

    case "missing": {
      if (status.source === "pin") {
        logger.info(
          `Installing project-pinned binary ${status.targetVersion} for ${platform}...`
        );
        const p = await installBinary(status.targetVersion, platform);
        await writeVaderLock(projectRoot, status.targetVersion, platform);
        return { path: p, version: status.targetVersion, platform };
      }
      if (status.source === "lock") {
        logger.info(
          `Installing binary ${status.targetVersion} for ${platform} (from vader.lock.json)...`
        );
        const p = await installBinary(status.targetVersion, platform);
        await writeVaderLock(projectRoot, status.targetVersion, platform);
        return { path: p, version: status.targetVersion, platform };
      }

      const yes =
        opts.auto ||
        (await confirm(
          `No ${platform} binary installed. Download ${status.targetVersion} now?`
        ));
      if (!yes) {
        throw new Error(
          `${platform} binary is required but not installed. Run \`vader update\` to install it.`
        );
      }
      const p = await installBinary(status.targetVersion, platform);
      console.log(p)
      await writeVaderLock(projectRoot, status.targetVersion, platform);
      return { path: p, version: status.targetVersion, platform };
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────────

async function maybeOfferUpdate(
  projectRoot: string,
  platform: BuildTarget,
  current: string,
  auto: boolean | undefined
): Promise<void> {
  let latest: RemoteRelease;
  try {
    latest = await fetchLatestRelease({ includePrerelease: true });
  } catch (e) {
    logger.warn(`Could not check for binary updates: ${String(e)}`);
    return;
  }
  if (latest.tag === current) return;
  if (compareSemverLoose(latest.tag, current) <= 0) return;

  logger.info(
    `Binary update available for ${platform}: ${current} → ${latest.tag}` +
      (latest.publishedAt ? `  (${formatAge(latest.publishedAt)})` : "")
  );
  if (latest.htmlUrl) logger.info(`  Release notes: ${latest.htmlUrl}`);

  const yes =
    auto ||
    (await confirmWithLink(
      `Update ${platform} binary to ${latest.tag}?`,
      latest.htmlUrl
    ));
  if (!yes) {
    logger.info(`Using existing ${platform} binary ${current}`);
    return;
  }

  await installBinary(latest.tag, platform);
  await writeVaderLock(projectRoot, latest.tag, platform);
}

async function maybeRemoteNewerThan(current: string): Promise<string | null> {
  try {
    const latest = await fetchLatestRelease({ includePrerelease: true });
    return compareSemverLoose(latest.tag, current) > 0 ? latest.tag : null;
  } catch {
    return null;
  }
}

function compareSemverLoose(a: string, b: string): number {
  const split = (s: string) => {
    const [core, pre] = s.replace(/^v/, "").split("-");
    return { core: core.split(".").map((n) => Number(n) || 0), pre: pre ?? "" };
  };
  const A = split(a);
  const B = split(b);
  for (let i = 0; i < 3; i++) {
    const av = A.core[i] ?? 0;
    const bv = B.core[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;
  if (!B.pre) return -1;
  return A.pre.localeCompare(B.pre);
}

// ─── update command ──────────────────────────────────────────────────────────

export async function runUpdate(
  projectRoot: string,
  platforms: BuildTarget[],
  apply: boolean,
  pin: boolean,
  unpin: boolean
): Promise<void> {
  if (unpin) {
    await unpinBinaryVersion(projectRoot);
    logger.info(
      "Binary is now floating to latest. Re-run `vader update` to fetch."
    );
    return;
  }

  if (platforms.length === 0) {
    logger.warn("No target platforms given to update. Nothing to do.");
    return;
  }

  logger.step("Checking for updates");

  // ─── 1. npm ────────────────────────────────────────────────────────────
  await updateNpmPackage(projectRoot, apply);

  // ─── 2. Binaries, one per platform ────────────────────────────────────
  let remote: RemoteRelease;
  try {
    remote = await fetchLatestRelease({ includePrerelease: true, force: true });
  } catch (e) {
    logger.error(`Binary update check failed: ${String(e)}`);
    return;
  }

  const pinVersion = await readPinnedVersion(projectRoot);
  const lock = await readVaderLock(projectRoot);

  if (pinVersion) {
    await handlePinnedUpdate(projectRoot, remote, pinVersion, platforms, apply);
    return;
  }

  for (const platform of platforms) {
    try {
      await updateOnePlatform(projectRoot, remote, platform, lock, apply, pin);
    } catch (e) {
      logger.error(`Failed to update ${platform} binary: ${String(e)}`);
    }
  }
}

async function updateNpmPackage(
  projectRoot: string,
  apply: boolean
): Promise<void> {
  let installedNpm: string | undefined;
  try {
    const pkg = JSON.parse(
      await fs.readFile(path.join(projectRoot, "package.json"), "utf8")
    );
    installedNpm =
      pkg?.dependencies?.[NPM_PACKAGE] ?? pkg?.devDependencies?.[NPM_PACKAGE];
  } catch {}

  let latestNpm: string | undefined;
  try {
    const meta = await (
      await fetch(`https://registry.npmjs.org/${NPM_PACKAGE}/latest`)
    ).json();
    latestNpm = meta.version as string;
  } catch (e) {
    logger.warn(`Could not check npm registry: ${String(e)}`);
  }

  if (!latestNpm) return;

  if (!installedNpm || installedNpm === latestNpm) {
    logger.success(
      `${NPM_PACKAGE} is up to date (${installedNpm ?? "not installed"})`
    );
    return;
  }

  logger.info(`${NPM_PACKAGE}: ${installedNpm} → ${latestNpm}`);
  const doIt =
    apply || (await confirm(`Update ${NPM_PACKAGE} to ${latestNpm} now?`));
  if (!doIt) return;

  logger.info(`Running bun add ${NPM_PACKAGE}@${latestNpm} ...`);
  const p = Bun.spawn(["bun", "add", `${NPM_PACKAGE}@${latestNpm}`], {
    cwd: projectRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await p.exited;
  if (code !== 0) logger.error(`${NPM_PACKAGE} update failed (exit ${code})`);
  else logger.success(`${NPM_PACKAGE} updated to ${latestNpm}`);
}

async function handlePinnedUpdate(
  projectRoot: string,
  remote: RemoteRelease,
  pinVersion: string,
  platforms: BuildTarget[],
  apply: boolean
): Promise<void> {
  if (pinVersion !== remote.tag) {
    logger.info(
      `Project pins binary ${pinVersion}. Latest is ${remote.tag}. ` +
        `Use \`vader update --unpin\` to float, or \`vader update --pin\` to change the pin.`
    );
  } else {
    logger.info(`Project pins binary ${pinVersion} (matches latest).`);
  }

  for (const platform of platforms) {
    const installed = await readLocalBinaryManifest();
    const installedForThis =
      installed && manifestPlatform(installed) === platform ? installed : null;

    if (
      installedForThis?.version === pinVersion &&
      fsSync.existsSync(installedForThis.path)
    ) {
      logger.success(`${platform} binary already at ${pinVersion}`);
    } else {
      const doIt =
        apply ||
        (await confirm(`Install pinned ${platform} binary ${pinVersion}?`));
      if (!doIt) {
        logger.info(`Skipped ${platform}.`);
        continue;
      }
      await installBinary(pinVersion, platform);
    }

    await writeVaderLock(projectRoot, pinVersion, platform);
  }
}

async function updateOnePlatform(
  projectRoot: string,
  remote: RemoteRelease,
  platform: BuildTarget,
  lock: Awaited<ReturnType<typeof readVaderLock>>,
  apply: boolean,
  pin: boolean
): Promise<void> {
  const installed = await readLocalBinaryManifest();
  const installedForThis =
    installed && manifestPlatform(installed) === platform ? installed : null;

  const currentVersion = installedForThis?.version ?? null;
  const lockedVersion = lock?.binaries?.[platform]?.version ?? null;

  if (
    currentVersion === remote.tag &&
    installedForThis &&
    fsSync.existsSync(installedForThis.path)
  ) {
    logger.success(`${platform} binary already at ${remote.tag}`);
    await writeVaderLock(projectRoot, remote.tag, platform);
    if (pin) {
      await pinBinaryVersion(projectRoot, remote.tag, () => fetchAllReleases());
    }
    return;
  }

  const from = currentVersion ?? lockedVersion ?? "none";
  logger.info(
    `${platform} binary: ${from} → ${remote.tag}` +
      (remote.publishedAt ? `  (${formatAge(remote.publishedAt)})` : "")
  );
  if (remote.htmlUrl) logger.info(`  Release notes: ${remote.htmlUrl}`);

  const doBinary =
    apply ||
    (await confirmWithLink(
      `Download and install ${platform} binary ${remote.tag}?`,
      remote.htmlUrl
    ));
  if (!doBinary) {
    logger.info(`Skipped ${platform}. Run \`vader update\` again to install.`);
    return;
  }

  if (pin) {
    await pinBinaryVersion(projectRoot, remote.tag, () => fetchAllReleases());
  }
  await installBinary(remote.tag, platform);
  await writeVaderLock(projectRoot, remote.tag, platform);
}