import os from "os";
import path from "path";

/** Returns VaderJS' per-user cache directory on Windows, macOS and Linux. */
export function getVaderCacheDir(): string {
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "VaderJS", "Cache");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", "VaderJS");
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "vaderjs");
}

/** Returns VaderJS' binaries cache directory on Windows, macOS and Linux. */
export function getBinariesCacheDir(): string {
  return getVaderCacheDir();
}
