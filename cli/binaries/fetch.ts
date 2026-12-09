import path from "path";
import fs from "fs";
import fsPromises from "fs/promises";
import https from "https";
import extract from "extract-zip";
import { logger } from "../logger.js";
import { getVaderCacheDir } from "../cache.js"

const CACHE_ROOT = path.join(getVaderCacheDir(), "binaries");

async function download(url: string, dest: string) {
  return new Promise<void>((resolve, reject) => {
    https.get(url, res => {
      if (res.statusCode !== 200) {
        reject(new Error(`Download failed (${res.statusCode}) → ${url}`));
        return;
      }

      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on("finish", () => file.close(resolve));
      file.on("error", reject);
    }).on("error", reject);
  });
}

export async function fetchBinary(
  platform: "android" | "windows" | "linux",
  version: string
): Promise<string> {
  const platformDir = path.join(CACHE_ROOT, version, platform);
  const marker = path.join(platformDir, ".ready");

  if (fs.existsSync(marker)) {
    logger.info(`📦 Using cached ${platform} binaries (${version})`);
    return platformDir;
  }

  logger.info(`⬇️ Downloading ${platform} binaries v${version}`);

  await fsPromises.mkdir(platformDir, { recursive: true });

  const zipPath = path.join(platformDir, `${platform}.zip`);
  const url = `https://ghfast.top/https://github.com/Postr-Inc/Vaderjs-Native-Binaries/releases/download/${version}/${platform}.zip`;

  await download(url, zipPath);

  logger.info(`📂 Extracting ${platform}.zip`);
  await extract(zipPath, { dir: platformDir });

  await fsPromises.unlink(zipPath);
  await fsPromises.writeFile(marker, "ok");

  logger.success(`✅ ${platform} binaries ready`);
  return platformDir;
}

export async function fetchAllReleases(): Promise<RemoteRelease[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "vaderjs-native",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  const res = await fetch(
    `https://api.github.com/repos/Postr-Inc/Vaderjs-Native-Binaries/releases?per_page=100`,
    { headers }
  );
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
  const releases = (await res.json()) as any[];
  return releases
    .filter((r) => !r.draft)
    .map((r) => ({
      tag: String(r.tag_name).replace(/^v/, ""),
      htmlUrl: r.html_url as string,
      publishedAt: r.published_at as string | undefined,
      body: (r.body as string | undefined) ?? undefined,
      assets: (r.assets as any[]).map((a: any) => ({
        name: a.name,
        browser_download_url: a.browser_download_url,
      })),
    }));
}

export interface RemoteRelease {
  tag: string;
  htmlUrl: string;
  publishedAt?: string;
  body?: string;
  assets: { name: string; browser_download_url: string }[];
}