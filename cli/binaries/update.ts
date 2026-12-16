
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
  fetchCommitsBetween,
  getCommitCompareUrl,
  fetchLatestNpmPackage,
  fetchNpmCommitsBetween,
  getNpmCommitCompareUrl,
  type RemoteRelease,
  type RemoteNpmPackage,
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

export type BuildTarget =
  | "windows"
  | "linux"
  | "android"
  | "ios"
  | "macos";
  
export interface LocalBinaryManifest {
  binaries: Partial<
    Record<
      BuildTarget,
      {
        version: string;
        path: string;
      }
    >
  >;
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
    const data = JSON.parse(
      await fs.readFile(getManifestPath(), "utf8")
    );

    // Migrate the old single-platform manifest.
    if (data.version && data.path) {
      const platform = path.basename(data.path) as BuildTarget;

      if (
        platform === "windows" ||
        platform === "linux" ||
        platform === "android" ||
        platform === "ios"
        || platform === "macos"
      ) {
        return {
          binaries: {
            [platform]: {
              version: data.version,
              path: data.path,
            },
          },
        };
      }

      return { binaries: {} };
    }

    return {
      binaries: data.binaries ?? {},
    };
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
    JSON.stringify(manifest, null, 2) + "\n"
  );
}

// ─── installation ────────────────────────────────────────────────────────────

export async function installBinary(
  version: string,
  platform: BuildTarget
): Promise<string> {
  const versionDir = path.join(
    getBinariesCacheDir(),
    version,
    platform
  );

  await fs.rm(versionDir, {
    recursive: true,
    force: true,
  }).catch(() => {});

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

// ─── version comparison ──────────────────────────────────────────────────────

function compareSemverLoose(a: string, b: string): number {
  const split = (value: string) => {
    const [core, pre] = value.replace(/^v/, "").split("-");

    return {
      core: core.split(".").map((part) => Number(part) || 0),
      pre: pre ?? "",
    };
  };

  const A = split(a);
  const B = split(b);

  for (let i = 0; i < 3; i++) {
    const av = A.core[i] ?? 0;
    const bv = B.core[i] ?? 0;

    if (av !== bv) {
      return av - bv;
    }
  }

  if (A.pre === B.pre) return 0;
  if (!A.pre) return 1;
  if (!B.pre) return -1;

  return A.pre.localeCompare(B.pre);
}

// ─── update notifications ────────────────────────────────────────────────────

async function notifyBinaryUpdate(
  platform: BuildTarget,
  current: string | null,
  release: RemoteRelease
): Promise<void> {
  logger.info("");
  logger.info("════════════════════════════════════════");
  logger.info(`VaderJS binary update: ${platform}`);
  logger.info(
    current
      ? `Installed: ${current} → Available: ${release.tag}`
      : `Available version: ${release.tag}`
  );

  if (release.publishedAt) {
    logger.info(`Published: ${formatAge(release.publishedAt)}`);
  }

  logger.info("");
  logger.info("What's changed:");

  if (current) {
    try {
      const commits = await fetchCommitsBetween(
        current,
        release.tag
      );

      if (commits.length) {
        for (const commit of commits.slice(0, 10)) {
          logger.info(`  • ${commit.message}`);
          logger.info(`    ${commit.htmlUrl}`);
        }

        if (commits.length > 10) {
          logger.info(
            `  ... and ${commits.length - 10} more commits`
          );
        }
      } else {
        logger.info("No individual commits found.");
      }
    } catch (error) {
      logger.warn(
        `Could not retrieve binary commits: ${String(error)}`
      );
    }

    logger.info(
      `Compare: ${getCommitCompareUrl(current, release.tag)}`
    );
  } else if (release.body) {
    logger.info(release.body);
  }

  if (release.htmlUrl) {
    logger.info(`Release notes: ${release.htmlUrl}`);
  }

  logger.info("════════════════════════════════════════");
  logger.info("");
}

async function notifyNpmUpdate(
  current: string,
  latest: RemoteNpmPackage
): Promise<void> {
  logger.info("");
  logger.info("════════════════════════════════════════");
  logger.info(`${NPM_PACKAGE} update available`);
  logger.info(`Installed: ${current}`);
  logger.info(`Available: ${latest.version}`);
  logger.info("");
  logger.info("What's changed:");

  try {
    const commits = await fetchNpmCommitsBetween(
      latest.repositoryUrl,
      current,
      latest.version
    );

    if (commits.length) {
      for (const commit of commits.slice(0, 10)) {
        logger.info(`  • ${commit.message}`);
        logger.info(`    ${commit.htmlUrl}`);
      }

      if (commits.length > 10) {
        logger.info(
          `  ... and ${commits.length - 10} more commits`
        );
      }
    } else {
      logger.info(
        "No GitHub commit history available for this version range."
      );
    }
  } catch (error) {
    logger.warn(
      `Could not retrieve npm package commits: ${String(error)}`
    );
  }

  const compareUrl = getNpmCommitCompareUrl(
    latest.repositoryUrl,
    current,
    latest.version
  );

  if (compareUrl) {
    logger.info(`Compare: ${compareUrl}`);
  }

  logger.info(`npm package: ${latest.packageUrl}`);

  logger.info("════════════════════════════════════════");
  logger.info("");
}

async function notifyFirstBinaryInstall(
  platform: BuildTarget,
  release: RemoteRelease
): Promise<void> {
  logger.info("");
  logger.info(`Latest ${platform} binary: ${release.tag}`);

  if (release.body) {
    logger.info(release.body);
  }

  if (release.htmlUrl) {
    logger.info(`Release notes: ${release.htmlUrl}`);
  }
}

// ─── status ──────────────────────────────────────────────────────────────────

export async function checkBinaryStatus(
  projectRoot: string,
  platform: BuildTarget
): Promise<BinaryStatus> {
  const installed = await readLocalBinaryManifest();
  const pin = await readPinnedVersion(projectRoot);
  const lock = await readVaderLock(projectRoot);

  const installedForThisPlatform =
    installed.binaries[platform] ?? null;

  const lockedVersion =
    lock?.binaries?.[platform]?.version ?? undefined;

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
      target = (
        await fetchLatestRelease({
          includePrerelease: true,
        })
      ).tag;
    } catch (error) {
      if (
        installedForThisPlatform &&
        fsSync.existsSync(installedForThisPlatform.path)
      ) {
        logger.warn(
          `Could not check for updates: ${String(error)}; ` +
            `using local ${installedForThisPlatform.version}`
        );

        return {
          state: "ready",
          version: installedForThisPlatform.version,
          path: installedForThisPlatform.path,
          source: "latest",
        };
      }

      throw new Error(
        `No local binary and remote is unreachable: ${String(error)}`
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

  return {
    state: "missing",
    targetVersion: target,
    source,
  };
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
      const lockedVersion =
        lock?.binaries?.[platform]?.version ?? undefined;

      if (lockedVersion !== status.version) {
        await writeVaderLock(
          projectRoot,
          status.version,
          platform
        );
      }

      if (status.source !== "pin") {
        await maybeOfferUpdate(
          projectRoot,
          platform,
          status.version,
          opts.auto
        );
      }

      // maybeOfferUpdate may have installed a newer version.
      const refreshed = await readLocalBinaryManifest();
      const current = refreshed.binaries[platform];

      if (current && fsSync.existsSync(current.path)) {
        return {
          path: current.path,
          version: current.version,
          platform,
        };
      }

      return {
        path: status.path,
        version: status.version,
        platform,
      };
    }

    case "stale": {
      if (status.source === "pin") {
        logger.info(
          `Project pins binary ${status.targetVersion} for ${platform}; installing...`
        );

        const p = await installBinary(
          status.targetVersion,
          platform
        );

        await writeVaderLock(
          projectRoot,
          status.targetVersion,
          platform
        );

        return {
          path: p,
          version: status.targetVersion,
          platform,
        };
      }

      if (status.source === "lock") {
        const newer = await maybeRemoteNewerThan(
          status.targetVersion
        );

        if (newer) {
          await notifyBinaryUpdate(
            platform,
            status.localVersion,
            newer
          );

          if (!opts.auto) {
            const yes = await confirm(
              `Update ${platform} binary to ${newer.tag}?`
            );

            if (yes) {
              const p = await installBinary(
                newer.tag,
                platform
              );

              await writeVaderLock(
                projectRoot,
                newer.tag,
                platform
              );

              return {
                path: p,
                version: newer.tag,
                platform,
              };
            }
          }
        }

        // Keep the project's locked version unless the user approves.
        const p = await installBinary(
          status.targetVersion,
          platform
        );

        await writeVaderLock(
          projectRoot,
          status.targetVersion,
          platform
        );

        return {
          path: p,
          version: status.targetVersion,
          platform,
        };
      }

      const release = await fetchLatestRelease({
        includePrerelease: true,
      });

      await notifyBinaryUpdate(
        platform,
        status.localVersion,
        release
      );

      const p = await installBinary(
        status.targetVersion,
        platform
      );

      await writeVaderLock(
        projectRoot,
        status.targetVersion,
        platform
      );

      return {
        path: p,
        version: status.targetVersion,
        platform,
      };
    }

    case "missing": {
      if (status.source === "pin") {
        logger.info(
          `Installing project-pinned binary ${status.targetVersion} for ${platform}...`
        );

        const p = await installBinary(
          status.targetVersion,
          platform
        );

        await writeVaderLock(
          projectRoot,
          status.targetVersion,
          platform
        );

        return {
          path: p,
          version: status.targetVersion,
          platform,
        };
      }

      if (status.source === "lock") {
        const newer = await maybeRemoteNewerThan(
          status.targetVersion
        );

        if (newer) {
          await notifyBinaryUpdate(
            platform,
            status.targetVersion,
            newer
          );
        }

        logger.info(
          `Installing binary ${status.targetVersion} for ${platform} from vader.lock.json...`
        );

        const p = await installBinary(
          status.targetVersion,
          platform
        );

        await writeVaderLock(
          projectRoot,
          status.targetVersion,
          platform
        );

        return {
          path: p,
          version: status.targetVersion,
          platform,
        };
      }

      const release = await fetchLatestRelease({
        includePrerelease: true,
      });

      await notifyFirstBinaryInstall(platform, release);

      const yes =
        opts.auto ||
        (await confirm(
          `No ${platform} binary installed. Download ${status.targetVersion} now?`
        ));

      if (!yes) {
        throw new Error(
          `${platform} binary is required but not installed. ` +
            "Run `vader update` to install it."
        );
      }

      const p = await installBinary(
        status.targetVersion,
        platform
      );

      await writeVaderLock(
        projectRoot,
        status.targetVersion,
        platform
      );

      return {
        path: p,
        version: status.targetVersion,
        platform,
      };
    }
  }
}

// ─── update helpers ──────────────────────────────────────────────────────────

async function maybeOfferUpdate(
  projectRoot: string,
  platform: BuildTarget,
  current: string,
  auto: boolean | undefined
): Promise<void> {
  let latest: RemoteRelease;

  try {
    latest = await fetchLatestRelease({
      includePrerelease: true,
    });
  } catch (error) {
    logger.warn(
      `Could not check for binary updates: ${String(error)}`
    );
    return;
  }

  if (compareSemverLoose(latest.tag, current) <= 0) {
    return;
  }

  await notifyBinaryUpdate(platform, current, latest);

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

  await writeVaderLock(
    projectRoot,
    latest.tag,
    platform
  );

  logger.success(`${platform} binary updated to ${latest.tag}`);
}

async function maybeRemoteNewerThan(
  current: string
): Promise<RemoteRelease | null> {
  try {
    const latest = await fetchLatestRelease({
      includePrerelease: true,
    });

    return compareSemverLoose(latest.tag, current) > 0
      ? latest
      : null;
  } catch (error) {
    logger.warn(
      `Could not check for newer binary releases: ${String(error)}`
    );

    return null;
  }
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
    logger.warn(
      "No target platforms given to update. Nothing to do."
    );

    return;
  }

  logger.step("Checking for updates");

  // 1. Update the npm package.
  await updateNpmPackage(projectRoot, apply);

  // 2. Update platform binaries.
  let remote: RemoteRelease;

  try {
    remote = await fetchLatestRelease({
      includePrerelease: true,
      force: true,
    });
  } catch (error) {
    logger.error(
      `Binary update check failed: ${String(error)}`
    );
    return;
  }

  const pinVersion = await readPinnedVersion(projectRoot);
  const lock = await readVaderLock(projectRoot);

  if (pinVersion) {
    await handlePinnedUpdate(
      projectRoot,
      remote,
      pinVersion,
      platforms,
      apply
    );

    return;
  }

  for (const platform of platforms) {
    try {
      await updateOnePlatform(
        projectRoot,
        remote,
        platform,
        lock,
        apply,
        pin
      );
    } catch (error) {
      logger.error(
        `Failed to update ${platform} binary: ${String(error)}`
      );
    }
  }
}

// ─── npm package update ───────────────────────────────────────────────────────

async function getInstalledNpmVersion(
  projectRoot: string
): Promise<string | undefined> {
  try {
    const installedPackage = JSON.parse(
      await fs.readFile(
        path.join(
          projectRoot,
          "node_modules",
          NPM_PACKAGE,
          "package.json"
        ),
        "utf8"
      )
    );

    if (installedPackage.version) {
      return String(installedPackage.version);
    }
  } catch {
    // Fall back to the package.json dependency declaration.
  }

  try {
    const packageJson = JSON.parse(
      await fs.readFile(
        path.join(projectRoot, "package.json"),
        "utf8"
      )
    );

    const declared =
      packageJson?.dependencies?.[NPM_PACKAGE] ??
      packageJson?.devDependencies?.[NPM_PACKAGE];

    if (declared) {
      return String(declared).replace(/^[^0-9]*/, "");
    }
  } catch {
    // No package.json or dependency declaration.
  }

  return undefined;
}

async function updateNpmPackage(
  projectRoot: string,
  apply: boolean
): Promise<void> {
  let latest: RemoteNpmPackage;

  try {
    latest = await fetchLatestNpmPackage();
  } catch (error) {
    logger.warn(
      `Could not check npm registry: ${String(error)}`
    );
    return;
  }

  const installed = await getInstalledNpmVersion(projectRoot);

  if (!installed) {
    logger.info(
      `${NPM_PACKAGE} is not installed in this project.`
    );
    return;
  }

  if (compareSemverLoose(latest.version, installed) <= 0) {
    logger.success(
      `${NPM_PACKAGE} is up to date (${installed})`
    );
    return;
  }

  await notifyNpmUpdate(installed, latest);

  const yes =
    apply ||
    (await confirm(
      `Update ${NPM_PACKAGE} from ${installed} to ${latest.version}?`
    ));

  if (!yes) {
    logger.info(
      `Keeping ${NPM_PACKAGE} ${installed}.`
    );
    return;
  }

  logger.info(
    `Running bun add ${NPM_PACKAGE}@${latest.version}...`
  );

  const process = Bun.spawn(
    ["bun", "add", `${NPM_PACKAGE}@${latest.version}`],
    {
      cwd: projectRoot,
      stdout: "inherit",
      stderr: "inherit",
    }
  );

  const code = await process.exited;

  if (code !== 0) {
    logger.error(
      `${NPM_PACKAGE} update failed (exit ${code})`
    );
  } else {
    logger.success(
      `${NPM_PACKAGE} updated to ${latest.version}`
    );
  }
}

// ─── pinned updates ──────────────────────────────────────────────────────────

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
        "Use `vader update --unpin` to float, or `vader update --pin` to change the pin."
    );
  } else {
    logger.info(
      `Project pins binary ${pinVersion} (matches latest).`
    );
  }

  for (const platform of platforms) {
    const installed = await readLocalBinaryManifest();

    const installedForThis =
      installed.binaries[platform] ?? null;

    if (
      installedForThis?.version === pinVersion &&
      fsSync.existsSync(installedForThis.path)
    ) {
      logger.success(
        `${platform} binary already at ${pinVersion}`
      );
    } else {
      const yes =
        apply ||
        (await confirm(
          `Install pinned ${platform} binary ${pinVersion}?`
        ));

      if (!yes) {
        logger.info(`Skipped ${platform}.`);
        continue;
      }

      await installBinary(pinVersion, platform);
    }

    await writeVaderLock(
      projectRoot,
      pinVersion,
      platform
    );
  }
}

// ─── individual platform update ──────────────────────────────────────────────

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
    installed.binaries[platform] ?? null;

  const currentVersion =
    installedForThis?.version ?? null;

  const lockedVersion =
    lock?.binaries?.[platform]?.version ?? null;

  if (
    currentVersion === remote.tag &&
    installedForThis &&
    fsSync.existsSync(installedForThis.path)
  ) {
    logger.success(
      `${platform} binary already at ${remote.tag}`
    );

    await writeVaderLock(
      projectRoot,
      remote.tag,
      platform
    );

    if (pin) {
      await pinBinaryVersion(
        projectRoot,
        remote.tag,
        () => fetchAllReleases({
          includePrerelease: true,
        })
      );
    }

    return;
  }

  const from = currentVersion ?? lockedVersion;

  await notifyBinaryUpdate(
    platform,
    from,
    remote
  );

  logger.info(
    `${platform} binary: ${from ?? "none"} → ${remote.tag}` +
      (remote.publishedAt
        ? ` (${formatAge(remote.publishedAt)})`
        : "")
  );

  const doBinary =
    apply ||
    (await confirmWithLink(
      `Download and install ${platform} binary ${remote.tag}?`,
      remote.htmlUrl
    ));

  if (!doBinary) {
    logger.info(
      `Skipped ${platform}. Run \`vader update\` again to install.`
    );
    return;
  }

  if (pin) {
    await pinBinaryVersion(
      projectRoot,
      remote.tag,
      () => fetchAllReleases({
        includePrerelease: true,
      })
    );
  }

  await installBinary(remote.tag, platform);

  await writeVaderLock(
    projectRoot,
    remote.tag,
    platform
  );

  logger.success(
    `${platform} binary updated to ${remote.tag}`
  );
}
