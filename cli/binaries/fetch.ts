
import path from "path";
import fs from "fs";
import fsPromises from "fs/promises";
import https from "https";
import extract from "extract-zip";
import { logger } from "../logger.js";
import { getVaderCacheDir } from "../cache.js";

const BINARY_REPO = "Postr-Inc/Vaderjs-Native-Binaries";
const BINARY_API = `https://api.github.com/repos/${BINARY_REPO}`;
const NPM_PACKAGE = "vaderjs-native";
const NPM_REGISTRY = `https://registry.npmjs.org/${NPM_PACKAGE}`;

const CACHE_ROOT = path.join(getVaderCacheDir(), "binaries");

export interface RemoteRelease {
  tag: string;
  htmlUrl: string;
  publishedAt?: string;
  body?: string;
  assets: {
    name: string;
    browser_download_url: string;
  }[];
}

export interface RemoteCommit {
  sha: string;
  message: string;
  htmlUrl: string;
}

export interface RemoteNpmPackage {
  name: string;
  version: string;
  packageUrl: string;
  repositoryUrl?: string;
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "vaderjs-native",
  };

  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  return headers;
}

async function download(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (
          res.statusCode &&
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location
        ) {
          res.resume();
          download(res.headers.location, dest).then(resolve, reject);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          reject(
            new Error(`Download failed (${res.statusCode}) → ${url}`)
          );
          return;
        }

        const file = fs.createWriteStream(dest);

        res.pipe(file);

        file.on("finish", () => {
          file.close(resolve);
        });

        file.on("error", (error) => {
          file.destroy();
          reject(error);
        });
      })
      .on("error", reject);
  });
}

// ─── binary downloads ────────────────────────────────────────────────────────

export async function fetchBinary(
  platform: "android" | "windows" | "linux" | "ios",
  version: string
): Promise<string> {
  const platformDir = path.join(CACHE_ROOT, version, platform);
  const marker = path.join(platformDir, ".ready");

  if (fs.existsSync(marker)) {
    logger.info(`Using cached ${platform} binaries (${version})`);
    return platformDir;
  }

  logger.info(`Downloading ${platform} binaries v${version}`);

  await fsPromises.mkdir(platformDir, { recursive: true });

  const zipPath = path.join(platformDir, `${platform}.zip`);

  const url =
    `https://ghfast.top/https://github.com/${BINARY_REPO}` +
    `/releases/download/${version}/${platform}.zip`;

  try {
    await download(url, zipPath);

    logger.info(`Extracting ${platform}.zip`);

    await extract(zipPath, { dir: platformDir });

    await fsPromises.unlink(zipPath).catch(() => {});
    await fsPromises.writeFile(marker, "ok");

    logger.success(`${platform} binaries ready`);

    return platformDir;
  } catch (error) {
    await fsPromises.rm(platformDir, {
      recursive: true,
      force: true,
    }).catch(() => {});

    throw error;
  }
}

// ─── binary releases ─────────────────────────────────────────────────────────

export async function fetchAllReleases(
  opts: {
    includePrerelease?: boolean;
    force?: boolean;
  } = {}
): Promise<RemoteRelease[]> {
  const res = await fetch(`${BINARY_API}/releases?per_page=100`, {
    headers: githubHeaders(),
  });

  if (!res.ok) {
    throw new Error(
      `GitHub API ${res.status}: ${await res.text()}`
    );
  }

  const releases = (await res.json()) as any[];

  return releases
    .filter((release) => !release.draft)
    .filter(
      (release) =>
        opts.includePrerelease !== false || !release.prerelease
    )
    .map((release) => ({
      tag: String(release.tag_name).replace(/^v/, ""),
      htmlUrl: String(release.html_url),
      publishedAt: release.published_at ?? undefined,
      body: release.body ?? undefined,
      assets: (release.assets ?? []).map((asset: any) => ({
        name: String(asset.name),
        browser_download_url: String(asset.browser_download_url),
      })),
    }));
}

export async function fetchLatestRelease(
  opts: {
    includePrerelease?: boolean;
    force?: boolean;
  } = {}
): Promise<RemoteRelease> {
  const releases = await fetchAllReleases(opts);

  if (!releases.length) {
    throw new Error("No published binary releases were found.");
  }

  releases.sort(
    (a, b) =>
      new Date(b.publishedAt ?? 0).getTime() -
      new Date(a.publishedAt ?? 0).getTime()
  );

  return releases[0];
}

// ─── GitHub commits ──────────────────────────────────────────────────────────

function normalizeGitHubRepository(repository: string): string | null {
  try {
    let value = repository.trim();

    value = value.replace(/^git\+/, "");
    value = value.replace(/\.git$/, "");

    if (value.startsWith("git@github.com:")) {
      value = value.replace("git@github.com:", "https://github.com/");
    }

    const url = new URL(value);

    if (url.hostname.toLowerCase() !== "github.com") {
      return null;
    }

    const parts = url.pathname
      .split("/")
      .filter(Boolean);

    if (parts.length < 2) {
      return null;
    }

    return `${parts[0]}/${parts[1]}`;
  } catch {
    return null;
  }
}

async function fetchRepositoryCommits(
  repository: string,
  from: string,
  to: string
): Promise<RemoteCommit[]> {
  const repo = normalizeGitHubRepository(repository);

  if (!repo) {
    return [];
  }

  const compare = async (
    base: string,
    head: string
  ): Promise<any> => {
    const url =
      `https://api.github.com/repos/${repo}/compare/` +
      `${encodeURIComponent(base)}...${encodeURIComponent(head)}`;

    const res = await fetch(url, {
      headers: githubHeaders(),
    });

    if (!res.ok) {
      throw new Error(
        `GitHub compare API ${res.status}: ${await res.text()}`
      );
    }

    return res.json();
  };

  let result: any;

  try {
    result = await compare(`v${from}`, `v${to}`);
  } catch {
    result = await compare(from, to);
  }

  return (result.commits ?? []).map((commit: any) => ({
    sha: String(commit.sha),
    message: String(commit.commit?.message ?? "")
      .split("\n")[0]
      .trim(),
    htmlUrl: String(commit.html_url),
  }));
}

export async function fetchCommitsBetween(
  from: string,
  to: string
): Promise<RemoteCommit[]> {
  return fetchRepositoryCommits(
    `https://github.com/${BINARY_REPO}`,
    from,
    to
  );
}

export function getCommitCompareUrl(
  from: string,
  to: string
): string {
  return `https://github.com/${BINARY_REPO}/compare/v${from}...v${to}`;
}

// ─── npm package metadata ────────────────────────────────────────────────────

export async function fetchLatestNpmPackage(): Promise<RemoteNpmPackage> {
  const res = await fetch(`${NPM_REGISTRY}/latest`, {
    headers: {
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    throw new Error(
      `npm registry ${res.status}: ${await res.text()}`
    );
  }

  const metadata = (await res.json()) as any;

  let repositoryUrl: string | undefined;

  if (typeof metadata.repository === "string") {
    repositoryUrl = metadata.repository;
  } else if (metadata.repository?.url) {
    repositoryUrl = String(metadata.repository.url);
  }

  return {
    name: String(metadata.name ?? NPM_PACKAGE),
    version: String(metadata.version),
    packageUrl: `https://www.npmjs.com/package/${NPM_PACKAGE}/v/${metadata.version}`,
    repositoryUrl,
  };
}

export async function fetchNpmCommitsBetween(
  repositoryUrl: string | undefined,
  from: string,
  to: string
): Promise<RemoteCommit[]> {
  if (!repositoryUrl) {
    return [];
  }

  return fetchRepositoryCommits(repositoryUrl, from, to);
}

export function getNpmCommitCompareUrl(
  repositoryUrl: string | undefined,
  from: string,
  to: string
): string | null {
  if (!repositoryUrl) {
    return null;
  }

  const repo = normalizeGitHubRepository(repositoryUrl);

  if (!repo) {
    return null;
  }

  return `https://github.com/${repo}/compare/v${from}...v${to}`;
}
