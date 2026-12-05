import path from "path";
import fsSync, { existsSync } from "fs";
//@ts-ignore
import pkg from "../../package.json" assert { type: "json" };
import fs from "fs/promises";
import os from "os";
import { ensureAndroidInstalled, findAndroidSdk } from "./sdk.js";
import { logger } from "../logger.js";
import { loadConfig } from "../../main.js";
import { Config } from "../../config/index.js";
import { fetchBinary } from "../binaries/fetch.js";
import { createHash } from "crypto";
import { getVaderCacheDir } from "../cache.js";

const PROJECT_ROOT = process.cwd();
const DIST_DIR = path.join(PROJECT_ROOT, "dist");

/* ---------------- Helpers ---------------- */
function getLocalIP(): string {
  const interfaces = os.networkInterfaces();
  const candidates: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const iface of list || []) {
      if (iface.family === "IPv4" && !iface.internal && !iface.address.startsWith("169.254.")) {
        candidates.push(iface.address);
      }
    }
  }
  const privateAddress = candidates.find(address =>
    /^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./.test(address)
  );
  return privateAddress || candidates[0] || "127.0.0.1";
}

function patchPermissions(projectDir: string) {
  const manifestPath = path.join(projectDir, "app", "src", "main", "AndroidManifest.xml");
  if (!existsSync(manifestPath)) throw new Error(`Android manifest not found: ${manifestPath}`);

  let content = fsSync.readFileSync(manifestPath, "utf8");
  const originalContent = content;
  content = content.replace(/^[ \t]*<uses-permission android:name="[^"]*" \/>[ \t]*\r?\n/gm, "");

  const basePerms = [
    '    <uses-permission android:name="android.permission.INTERNET" />',
    '    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />'
  ];
  const applicationIndex = content.indexOf("<application");
  if (applicationIndex !== -1) {
    const beforeApplication = content.substring(0, applicationIndex).replace(/[ \t\r\n]+$/, "");
    const afterApplication = content.substring(applicationIndex);
    content = beforeApplication + "\n" + basePerms.join("\n") + "\n" + afterApplication;
  }

  if (content !== originalContent) fsSync.writeFileSync(manifestPath, content, "utf8");
  logger.success("✅ Android permissions patched");
}

async function ensureLocalProperties(projectDir: string, sdkPath?: string) {
  const localPropsPath = path.join(projectDir, "local.properties");

  if (!sdkPath) {
    const sdkInfo = findAndroidSdk(); 
    sdkPath = sdkInfo?.sdkPath;
    if (!sdkPath) throw new Error("Android SDK not found");
  }

  const contents = `sdk.dir=${sdkPath.replace(/\\/g, "\\\\")}\n`;
  if (!existsSync(localPropsPath) || await fs.readFile(localPropsPath, "utf8") !== contents) {
    await fs.writeFile(localPropsPath, contents);
  }

  logger.success(`✅ Created local.properties → ${sdkPath}`);
}

async function copyDir(src: string, dest: string) {
  const entries = await fs.readdir(src, { withFileTypes: true });
  const sourceNames = new Set(entries.map(entry => entry.name));
  await fs.mkdir(dest, { recursive: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      if (existsSync(destPath) && !(await fs.stat(destPath)).isDirectory()) {
        await removeDir(destPath);
      }
      await copyDir(srcPath, destPath);
    } else {
      let unchanged = false;
      if (existsSync(destPath)) {
        const destinationStat = await fs.stat(destPath);
        if (destinationStat.isFile()) {
          const [sourceContent, destinationContent] = await Promise.all([
            fs.readFile(srcPath),
            fs.readFile(destPath)
          ]);
          unchanged = sourceContent.equals(destinationContent);
        } else {
          await removeDir(destPath);
        }
      }
      if (!unchanged) await fs.copyFile(srcPath, destPath);
    }

  }

  for (const entry of await fs.readdir(dest, { withFileTypes: true })) {
    if (!sourceNames.has(entry.name)) await removeDir(path.join(dest, entry.name));
  }
}

function findAndroidProjectDir(buildDir: string): string {
  const candidates = [buildDir, path.join(buildDir, "android")];
  for (const candidate of candidates) {
    if (
      existsSync(path.join(candidate, "app", "build.gradle.kts")) &&
      existsSync(path.join(candidate, "app", "src", "main", "AndroidManifest.xml"))
    ) return candidate;
  }
  throw new Error(`Android Gradle project not found under ${buildDir}`);
}

async function findFiles(directory: string, predicate: (name: string) => boolean): Promise<string[]> {
  const matches: string[] = [];
  const visit = async (currentDir: string): Promise<void> => {
    const entries = await fs.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
      } else if (entry.isFile() && predicate(entry.name)) {
        matches.push(entryPath);
      }
    }
  };
  await visit(directory);
  return matches;
}

async function patchKotlinPackages(
  projectDir: string,
  appId: string
): Promise<{ usesCompose: boolean; usesLifecycle: boolean }> {
  const javaDir = path.join(projectDir, "app", "src", "main", "java");
  if (!existsSync(javaDir)) throw new Error(`Android source directory not found: ${javaDir}`);

  const kotlinFiles = await findFiles(javaDir, name => name.endsWith(".kt"));
  if (!kotlinFiles.length) throw new Error(`No Kotlin sources found under ${javaDir}`);

  let usesCompose = false;
  let usesLifecycle = false;
  for (const filePath of kotlinFiles) {
    const originalContent = await fs.readFile(filePath, "utf8");
    if (/androidx\.(?:compose|tv)\.|@Composable/.test(originalContent)) usesCompose = true;
    if (/androidx\.lifecycle\./.test(originalContent)) usesLifecycle = true;
    let content = originalContent;
    if (/^package\s+[^\r\n]+/m.test(content)) {
      content = content.replace(/^package\s+[^\r\n]+/m, `package ${appId}`);
    } else {
      content = `package ${appId}\n\n${content}`;
    }
    if (content !== originalContent) await fs.writeFile(filePath, content, "utf8");
  }
  return { usesCompose, usesLifecycle };
}

async function removeDir(dir: string) {
  if (existsSync(dir)) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch (error: any) {
      if (error.code === 'EBUSY') {
        logger.warn(`⚠️ Directory ${dir} is busy, retrying...`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        try {
          await fs.rm(dir, { recursive: true, force: true });
        } catch (retryError) {
          logger.error(`❌ Failed to remove ${dir} after retry`);
          throw retryError;
        }
      } else {
        throw error;
      }
    }
  }
}

/* ---------------- Main Patches ---------------- */
async function patchMainActivity(projectDir: string, appId: string, isDev: boolean, config: Config) {
  const javaDir = path.join(projectDir, "app", "src", "main", "java");
  const mainActivities = await findFiles(javaDir, name => name === "MainActivity.kt");
  if (mainActivities.length !== 1) {
    throw new Error(`Expected one MainActivity.kt under ${javaDir}, found ${mainActivities.length}`);
  }

  const originalContent = await fs.readFile(mainActivities[0], "utf8");
  let content = originalContent;

  content = content.replace(/^package\s+[^\r\n]+/m, `package ${appId}`);

  const baseUrl = isDev
    ? `"http://${getLocalIP()}:${config.server?.port || 3000}/"`
    : `"file:///android_asset/${appId}/index.html"`;

  content = content.replace(/private\s+val\s+baseUrl\s*=\s*"[^"]*"/, `private val baseUrl = ${baseUrl}`);
  content = content.replace(/\{\{BASE_URL\}\}/g, baseUrl);
  content = content.replace(/\{\{DIAGNOSTICS_ENABLED\}\}/g, String(isDev));
  if (content !== originalContent) await fs.writeFile(mainActivities[0], content, "utf8");
  logger.success(`✅ MainActivity patched → ${baseUrl} (${isDev ? "DEV" : "PROD"} mode)`);
}

async function copyAssets(projectDir: string, APP_ID: string) {
  const assetsDir = path.join(projectDir, "app", "src", "main", "assets", APP_ID);
  
  if (!existsSync(DIST_DIR)) {
    await removeDir(assetsDir);
    await fs.mkdir(assetsDir, { recursive: true });
    const placeholderPath = path.join(assetsDir, "index.html");
    const placeholder = "<h1>No build output found</h1>";
    if (!existsSync(placeholderPath) || await fs.readFile(placeholderPath, "utf8") !== placeholder) {
      await fs.writeFile(placeholderPath, placeholder);
    }
    logger.warn("⚠️ Dist folder empty, created placeholder index.html");
    return;
  }
  
  await copyDir(DIST_DIR, assetsDir);
  logger.success(`✅ Assets copied → ${assetsDir}`);
}

function patchGradleFiles(
  projectDir: string,
  APP_ID: string,
  sourceFeatures: { usesCompose: boolean; usesLifecycle: boolean }
) {
  const buildGradlePath = path.join(projectDir, "app", "build.gradle.kts");
  if (!existsSync(buildGradlePath)) throw new Error(`Android app Gradle file not found: ${buildGradlePath}`);
  
  const patchComposeDependencies = (content: string): string => {
    let updated = content.replace(/\{\{APP_PACKAGE\}\}/g, APP_ID);
    if (!sourceFeatures.usesCompose) {
      const newline = updated.includes("\r\n") ? "\r\n" : "\n";
      updated = updated
        .split(/\r?\n/)
        .filter(line =>
          !line.includes("libs.plugins.kotlin.compose") &&
          !line.includes("libs.androidx.compose") &&
          !line.includes("libs.androidx.tv") &&
          (sourceFeatures.usesLifecycle || !line.includes("libs.androidx.lifecycle.runtime.ktx")) &&
          !line.includes("libs.androidx.activity.compose")
        )
        .join(newline)
        .replace(
          /^[ \t]*buildFeatures\s*\{\r?\n[ \t]*compose\s*=\s*true\r?\n[ \t]*\}\r?\n?/gm,
          ""
        );
      if (!updated.includes("androidx.activity:activity-ktx")) {
        updated = updated.replace(
          /implementation\(libs\.androidx\.appcompat\)/,
          '$&\n    implementation("androidx.activity:activity-ktx:1.8.0")'
        );
      }
    }
    return updated;
  };

  const appContent = fsSync.readFileSync(buildGradlePath, "utf8");
  const patchedAppContent = patchComposeDependencies(appContent);
  if (patchedAppContent !== appContent) fsSync.writeFileSync(buildGradlePath, patchedAppContent, "utf8");

  const rootBuildGradlePath = path.join(projectDir, "build.gradle.kts");
  if (existsSync(rootBuildGradlePath)) {
    const rootContent = fsSync.readFileSync(rootBuildGradlePath, "utf8");
    const patchedRootContent = patchComposeDependencies(rootContent);
    if (patchedRootContent !== rootContent) {
      fsSync.writeFileSync(rootBuildGradlePath, patchedRootContent, "utf8");
    }
  }

  logger.success("✅ Gradle files patched with package name");
}

function patchAppMeta(projectDir: string, config: Config) {
  const manifestPath = path.join(projectDir, "app", "src", "main", "AndroidManifest.xml");
  if (!existsSync(manifestPath)) throw new Error(`Android manifest not found: ${manifestPath}`);

  const originalContent = fsSync.readFileSync(manifestPath, "utf8");
  let content = originalContent;
  
  if (config.app?.name) {
    content = content.replace(/android:label="[^"]*"/, `android:label="${config.app.name}"`);
  }
  
  if (config.app?.version) {
    content = content.replace(/android:versionCode="[^"]*"/, `android:versionCode="${config.app.version.code}"`);
    content = content.replace(/android:versionName="[^"]*"/, `android:versionName="${config.app.version.name}"`);
  }

  if (content !== originalContent) fsSync.writeFileSync(manifestPath, content, "utf8");
  logger.success("✅ App metadata patched");
}

export async function addDeepLinks(projectDir: string) {
  const config: Config = await loadConfig(PROJECT_ROOT);

  const manifestPath = path.join(projectDir, 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!existsSync(manifestPath)) throw new Error(`Android manifest not found: ${manifestPath}`);
  let manifest = fsSync.readFileSync(manifestPath, 'utf8');

  const originalManifest = manifest;
  const startMarker = "        <!-- VADERJS_DEEP_LINKS_START -->";
  const endMarker = "        <!-- VADERJS_DEEP_LINKS_END -->";
  const deepLinks = config.platforms?.android?.deepLinks || [];
  const markerStart = manifest.indexOf(startMarker);
  const markerEnd = manifest.indexOf(endMarker);
  if ((markerStart >= 0) !== (markerEnd >= 0) || markerEnd < markerStart) {
    throw new Error(`Malformed generated deep-link markers in ${manifestPath}`);
  }

  if (deepLinks.length > 0) {
    const intentFilters = deepLinks.map(scheme =>
      [
        '        <intent-filter android:autoVerify="true">',
        '            <action android:name="android.intent.action.VIEW" />',
        '            <category android:name="android.intent.category.DEFAULT" />',
        '            <category android:name="android.intent.category.BROWSABLE" />',
        `            <data android:scheme="${scheme}" />`,
        '        </intent-filter>'
      ].join("\n")
    ).join("\n");
    const block = `${startMarker}\n${intentFilters}\n${endMarker}`;
    if (markerStart >= 0) {
      manifest = manifest.slice(0, markerStart) +
        block +
        manifest.slice(markerEnd + endMarker.length);
    } else {
      const activityTag = /<activity[^>]*MainActivity[^>]*>/;
      if (!activityTag.test(manifest)) throw new Error(`MainActivity declaration not found in ${manifestPath}`);
      manifest = manifest.replace(activityTag, `$&\n${block}`);
    }
  } else if (markerStart >= 0) {
    manifest = manifest.slice(0, markerStart) +
      manifest.slice(markerEnd + endMarker.length);
  }

  if (manifest !== originalManifest) {
    fsSync.writeFileSync(manifestPath, manifest);
    if (deepLinks.length > 0) logger.success(`✅ Added ${deepLinks.length} deep link(s)`);
  }
}


async function hashDirectory(directory: string): Promise<string> {
  const hash = createHash("sha256");
  const ignored = new Set([".gradle", "build"]);
  const visit = async (current: string): Promise<void> => {
    const entries = (await fs.readdir(current, { withFileTypes: true }))
      .filter(entry => !ignored.has(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const relative = path.relative(directory, absolute).split(path.sep).join("/");
      if (entry.isDirectory()) {
        hash.update(`D:${relative}\0`);
        await visit(absolute);
      } else if (entry.isFile() && entry.name !== "local.properties") {
        hash.update(`F:${relative}\0`);
        hash.update(await fs.readFile(absolute));
        hash.update("\0");
      }
    }
  };
  await visit(directory);
  return hash.digest("hex");
}

async function hashAssets(directory: string): Promise<string> {
  if (!existsSync(directory)) return "no-dist";
  return hashDirectory(directory);
}

/* ---------------- Main Build Function ---------------- */
export async function buildAndroid(isDev = false) {
  const config: Config = await loadConfig(process.cwd());
  const APP_ID = config.app?.id || "com.vaderjs.app";
  const BUILD_SRC = await fetchBinary("android", pkg.binaryVersion);
  const BUILD_DIR = path.join(process.cwd(), "build", "android-src", APP_ID);
  const TEMPLATE_VERSION_FILE = path.join(BUILD_DIR, ".vaderjs-binary-version");

  logger.step("🚀 Android Build");
  ensureAndroidInstalled();

  const expectedVersion = String(pkg.binaryVersion);
  const hasCurrentTemplate =
    existsSync(TEMPLATE_VERSION_FILE) &&
    fsSync.readFileSync(TEMPLATE_VERSION_FILE, "utf8") === expectedVersion &&
    [BUILD_DIR, path.join(BUILD_DIR, "android")].some(projectDir =>
      existsSync(path.join(projectDir, "app", "build.gradle.kts")) &&
      existsSync(path.join(projectDir, "app", "src", "main", "AndroidManifest.xml"))
    );
  if (!hasCurrentTemplate) {
    await removeDir(BUILD_DIR);
    await copyDir(BUILD_SRC, BUILD_DIR);
    await fs.writeFile(TEMPLATE_VERSION_FILE, expectedVersion);
  }

  const ANDROID_PROJECT_DIR = findAndroidProjectDir(BUILD_DIR);

  // Patch package and project files without invalidating unchanged Gradle inputs.
  const sourceFeatures = await patchKotlinPackages(ANDROID_PROJECT_DIR, APP_ID);
  await ensureLocalProperties(ANDROID_PROJECT_DIR);
   
  await patchMainActivity(ANDROID_PROJECT_DIR, APP_ID, isDev, config);
  patchGradleFiles(ANDROID_PROJECT_DIR, APP_ID, sourceFeatures);

  // Apply patches and sync assets while preserving unchanged files.
  patchPermissions(ANDROID_PROJECT_DIR);
  patchAppMeta(ANDROID_PROJECT_DIR, config);
  await copyAssets(ANDROID_PROJECT_DIR, APP_ID);
  await addDeepLinks(ANDROID_PROJECT_DIR);


  // Reuse a completed APK across checkouts and projects on this machine when
  // every input that can affect the APK is identical.
  const nativeFingerprint = await hashDirectory(ANDROID_PROJECT_DIR);
  const assetsFingerprint = await hashAssets(DIST_DIR);
  const fingerprint = createHash("sha256").update(JSON.stringify({
    binaryVersion: expectedVersion,
    appId: APP_ID,
    dev: isDev,
    devServerAddress: isDev ? getLocalIP() : null,
    config,
    nativeFingerprint,
    assetsFingerprint
  })).digest("hex");
  const artifactCacheDir = path.join(getVaderCacheDir(), "android", "apks");
  const cachedApk = path.join(artifactCacheDir, `${fingerprint}.apk`);
  const APK_SRC = path.join(ANDROID_PROJECT_DIR, "app", "build", "outputs", "apk", "debug", "app-debug.apk");

  if (existsSync(cachedApk)) {
    logger.success("⚡ Android APK cache hit — skipping Gradle");
    await fs.mkdir(path.dirname(APK_SRC), { recursive: true });
    await fs.copyFile(cachedApk, APK_SRC);
  } else {
    // 6. Run Gradle from the project root.
    const gradleWrapperPath = path.join(
      ANDROID_PROJECT_DIR,
      process.platform === "win32" ? "gradlew.bat" : "gradlew"
    );
    const hasWrapper = existsSync(gradleWrapperPath);
    const gradleCmd = hasWrapper
      ? process.platform === "win32" ? ".\\gradlew.bat" : gradleWrapperPath
      : "gradle";

    if (!hasWrapper) {
      logger.warn(`⚠️ Gradle wrapper not found at ${gradleWrapperPath}; using system Gradle`);
    } else {
      logger.info(`✅ Found Gradle wrapper at: ${gradleWrapperPath}`);
      if (process.platform !== "win32") await fs.chmod(gradleWrapperPath, 0o755);
    }

    logger.info("⚙️ Running Gradle assembleDebug...");
    const gradleArgs = ["assembleDebug", "--build-cache", "--configuration-cache", "--parallel"];
    const proc = process.platform === "win32"
      ? Bun.spawn(
          [
            process.env.ComSpec || "cmd.exe",
            "/d",
            "/c",
            `${gradleCmd} ${gradleArgs.join(" ")}`
          ],
          {
            cwd: ANDROID_PROJECT_DIR,
            stdout: "inherit",
            stderr: "inherit",
            stdin: "inherit"
          }
        )
      : Bun.spawn([gradleCmd, ...gradleArgs], {
          cwd: ANDROID_PROJECT_DIR,
          stdout: "inherit",
          stderr: "inherit",
          stdin: "inherit"
        });

    const exitCode = await proc.exited;
    if (exitCode !== 0) throw new Error(`Gradle failed with exit code ${exitCode}`);
    if (!existsSync(APK_SRC)) throw new Error(`APK not found after build. Checked: ${APK_SRC}`);
    await fs.mkdir(artifactCacheDir, { recursive: true });
    await fs.copyFile(APK_SRC, cachedApk);
    logger.success("✅ Android APK stored in the shared build cache");
  }

  // 7. Copy APK to top-level build folder
  const APK_SRC = path.join(ANDROID_PROJECT_DIR, "app", "build", "outputs", "apk", "debug", "app-debug.apk");
  const APK_DEST_DIR = path.join(PROJECT_ROOT, "build");
  
  if (!existsSync(APK_DEST_DIR)) {
    await fs.mkdir(APK_DEST_DIR, { recursive: true });
  }
  
  const APK_DEST = path.join(APK_DEST_DIR, `${APP_ID}-debug.apk`);

  if (!existsSync(APK_SRC)) throw new Error(`APK not found after build. Checked: ${APK_SRC}`);
  
  await fs.copyFile(APK_SRC, APK_DEST);
  logger.success(`✅ APK ready → ${APK_DEST}`);
  
  return APK_DEST;
}
