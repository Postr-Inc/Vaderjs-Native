import fs from "fs";
import os from "os";
import path from "path";
import { logger } from "../logger.js";

export function findAndroidSdk() {
  const home = os.homedir();
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.platform === "win32" ? path.join(home, "AppData", "Local", "Android", "Sdk") : null,
    process.platform === "darwin" ? path.join(home, "Library", "Android", "sdk") : null,
    process.platform === "linux" ? path.join(home, "Android", "Sdk") : null,
  ].filter((value): value is string => Boolean(value));

  for (const candidate of [...new Set(candidates)]) {
    const sdk = path.resolve(candidate);
    const adb = path.join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
    if (fs.existsSync(adb)) return { sdkPath: sdk, adbPath: adb };
  }
  return null;
}

export function ensureAndroidInstalled() {
  const sdk = findAndroidSdk();
  if (!sdk) {
    logger.error("Android SDK / adb not found");
    console.log(`
Install Android Studio:
https://developer.android.com/studio

Install Android SDK and Platform Tools, then set ANDROID_HOME
(or ANDROID_SDK_ROOT) to your SDK directory.
`);
    process.exit(1);
  }
  return sdk;
}
