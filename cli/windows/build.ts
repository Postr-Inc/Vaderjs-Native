import fs from "fs/promises";
import path from "path";
import { spawn, execSync } from "child_process";
import { loadConfig } from "../../main";
import { Config } from "../../config/index";
import { fetchBinary } from "../binaries/fetch.js";

// @ts-ignore
import pkg from "../../package.json" assert { type: "json" };

const PROJECT_ROOT = process.cwd();
const DIST_DIR = path.join(PROJECT_ROOT, "dist");
const BUILD_DIR = path.join(PROJECT_ROOT, "build", "windows-src", "windows");
const RELEASE_DIR = path.join(PROJECT_ROOT, "release");

/* --------------------------- Logging --------------------------- */

function logStep(msg: string) {
    console.log(`\n=== ${msg} ===`);
}

function logSuccess(msg: string) {
    console.log(`✓ ${msg}`);
}

function logInfo(msg: string) {
    console.log(`ℹ️  ${msg}`);
}

function logWarn(msg: string) {
    console.warn(`⚠️  ${msg}`);
}

/* --------------------------- Windows Config --------------------------- */

interface WindowsConfig {
    publisher: string;
    icon: string;
    executionAlias: string;
    sdkVersion: string;
    minSdkVersion: string;
    customCsproj?: string;
    customMainWindow?: string;
    outputDir?: string;
    buildProfile?: "Debug" | "Release" | string;
}

async function getWindowsConfig(): Promise<WindowsConfig> {
    const config: Config = await loadConfig();

    const defaultConfig: WindowsConfig = {
        publisher: "CN=MyApp",
        icon: "./public/windows/icon.ico",
        executionAlias: "my-app",
        sdkVersion: "10.0.19041.0",
        minSdkVersion: "10.0.17763.0"
    };

    const envConfig = process.env.WINDOWS_CONFIG
        ? JSON.parse(process.env.WINDOWS_CONFIG)
        : {};

    return {
        ...defaultConfig,
        ...(config.platforms.windows || {}),
        ...envConfig
    };
}

/* --------------------------- File Utilities --------------------------- */

async function updateAssetsIfNeeded(
    sourceDir: string,
    targetDir: string
): Promise<void> {
    await fs.access(sourceDir);

    await fs.rm(targetDir, {
        recursive: true,
        force: true
    });

    await fs.mkdir(targetDir, {
        recursive: true
    });

    await fs.cp(sourceDir, targetDir, {
        recursive: true,
        force: true
    });
}

/**
 * Recursively searches a directory for a .csproj file.
 * Returns the first matching project.
 */
async function findCsproj(dir: string): Promise<string> {
    const entries = await fs.readdir(dir, {
        withFileTypes: true
    });

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isFile() && entry.name.toLowerCase().endsWith(".csproj")) {
            return fullPath;
        }
    }

    for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const fullPath = path.join(dir, entry.name);

        const result = await findCsproj(fullPath).catch(error => {
            if (error.code === "ENOENT" || error.code === "ENOTDIR") {
                return null;
            }

            throw error;
        });

        if (result) return result;
    }

    throw new Error(
        `No .csproj file found inside Windows template: ${dir}`
    );
}

/**
 * Finds a file inside the discovered project directory.
 */
async function findProjectFile(
    projectDir: string,
    filename: string
): Promise<string> {
    const entries = await fs.readdir(projectDir);

    const match = entries.find(
        entry => entry.toLowerCase() === filename.toLowerCase()
    );

    if (!match) {
        throw new Error(
            `Required file "${filename}" not found in ${projectDir}`
        );
    }

    return path.join(projectDir, match);
}

/* --------------------------- Patch Helpers --------------------------- */

async function patchMainWindow(
    isDev: boolean,
    title: string,
    projectDir: string
) {
    const config: Config = await loadConfig();
    const windowsConfig = await getWindowsConfig();

    const mainCsPath = await findProjectFile(
        projectDir,
        "MainWindow.xaml.cs"
    );

    let content: string;

    if (windowsConfig.customMainWindow) {
        content = await fs.readFile(
            path.resolve(PROJECT_ROOT, windowsConfig.customMainWindow),
            "utf8"
        );
    } else {
        content = await fs.readFile(mainCsPath, "utf8");
    }

    if (!windowsConfig.customMainWindow) {
        if (isDev) {
            const devPort = config.server?.port || 3000;
            const devUrl = `http://127.0.0.1:${devPort}/index.html`;

            content = content.replace(
                /WebViewUrl\s*=\s*.*?;/,
                `WebViewUrl = "${devUrl}";`
            );
        }

        const titleRegex = /(this\.Title\s*=\s*").*?(")/;

        content = content.replace(
            titleRegex,
            `$1${title}$2`
        );
    }

    await fs.writeFile(mainCsPath, content, "utf8");
}

async function patchCsproj(
    csprojPath: string
) {
    const windowsConfig = await getWindowsConfig();

    if (windowsConfig.customCsproj) {
        await fs.copyFile(
            path.resolve(PROJECT_ROOT, windowsConfig.customCsproj),
            csprojPath
        );

        return;
    }

    let csproj = await fs.readFile(csprojPath, "utf8");

    csproj = csproj.replace(
        /<TargetFramework>.*?<\/TargetFramework>/,
        `<TargetFramework>net8.0-windows${windowsConfig.sdkVersion}</TargetFramework>`
    );

    // Ensure SelfContained is declared. The WindowsAppSDK SingleFile
    // targets warn unless this is set explicitly in the csproj
    // (the -r/--self-contained CLI flags alone aren't enough there).
    if (!csproj.includes("<SelfContained>")) {
        csproj = csproj.replace(
            /<\/PropertyGroup>/,
            `  <SelfContained>true</SelfContained>
</PropertyGroup>`
        );
    }

    if (!csproj.includes("<EnableMsixTooling>")) {
        csproj = csproj.replace(
            /<\/PropertyGroup>/,
            `  <EnableMsixTooling>true</EnableMsixTooling>
  <PublishSingleFile>true</PublishSingleFile>
</PropertyGroup>`
        );
    }

    if (!csproj.includes('<Content Include="Web\\**\\*.*">')) {
        csproj = csproj.replace(
            /<\/Project>/,
            `
  <ItemGroup>
    <Content Include="Web\\**\\*.*">
      <CopyToOutputDirectory>PreserveNewest</CopyToOutputDirectory>
    </Content>
  </ItemGroup>
</Project>`
        );
    }

    await fs.writeFile(csprojPath, csproj, "utf8");
}

/* --------------------------- Process Utilities --------------------------- */

async function killExistingProcess(exeName: string) {
    try {
        const exeWithExt = exeName.toLowerCase().endsWith(".exe")
            ? exeName
            : `${exeName}.exe`;

        // taskkill is executed via the shell (execSync default on Windows),
        // so the image name must be quoted. We also quote because
        // exeName may contain spaces ("project vader.exe").
        execSync(
            `taskkill /F /IM "${exeWithExt.replace(/"/g, '\\"')}" /T`,
            {
                stdio: "ignore",
                windowsHide: true
            }
        );
    } catch {}
}

async function runCommand(
    cmd: string,
    args: string[]
): Promise<void> {
    return new Promise((resolve, reject) => {
        // spawn with an argv array never goes through a shell, so spaces in
        // args (paths, `AssemblyName=project vader`, etc.) are safe.
        const p = spawn(cmd, args, {
            stdio: "inherit",
            windowsHide: true
        });

        p.on("error", reject);

        p.on("exit", (code, signal) => {
            if (code === 0) {
                resolve();
            } else {
                reject(
                    new Error(
                        `${cmd} failed (exit code: ${code}, signal: ${signal})`
                    )
                );
            }
        });
    });
}

/**
 * Asks MSBuild where the built assembly actually landed, instead of
 * reconstructing the output path by hand. This is what eliminates the
 * doubled "App1\App1\bin" bug: we never join projectFolderName to a
 * projectDir that already contains it.
 */
async function getTargetPath(
    csprojPath: string,
    configuration: string
): Promise<string> {
    return new Promise((resolve, reject) => {
        const p = spawn(
            "dotnet",
            [
                "build",
                csprojPath,
                "-c",
                configuration,
                "--nologo",
                "-getProperty:TargetPath"
            ],
            { stdio: ["ignore", "pipe", "inherit"], windowsHide: true }
        );

        let out = "";
        p.stdout?.on("data", chunk => (out += chunk.toString()));

        p.on("error", reject);
        p.on("exit", code => {
            if (code !== 0) {
                return reject(new Error(`dotnet build -getProperty failed (${code})`));
            }
            // MSBuild prints the value followed by a trailing newline.
            const targetPath = out.trim().split(/\r?\n/).pop() || "";
            if (!targetPath) {
                return reject(new Error("MSBuild returned an empty TargetPath"));
            }
            resolve(targetPath);
        });
    });
}

/* --------------------------- Template Init --------------------------- */

async function initWindowsTemplate(version: string) {
    const binaryDir = await fetchBinary("windows", version);

    logSuccess("Windows binary fetched: " + binaryDir);

    await fs.mkdir(BUILD_DIR, {
        recursive: true
    });

    await fs.cp(binaryDir, BUILD_DIR, {
        recursive: true,
        force: true
    });
}

/* --------------------------- Main Build --------------------------- */

export async function buildWindows(isDev = false) {
    const config = await loadConfig();
    const exeName = config.app.name;

    logStep(`Windows Build (${isDev ? "Dev" : "Prod"})`);

    // If the exe name has spaces, warn once — it's legal but is a common
    // source of downstream path assumptions that split on whitespace.
    if (/\s/.test(exeName)) {
        logWarn(
            `App name "${exeName}" contains spaces. ` +
            `This is supported, but any code that splits paths or ` +
            `command strings on whitespace will misbehave.`
        );
    }

    await killExistingProcess(exeName);

    // Initialize template if missing.
    const buildDirExists = await fs.stat(BUILD_DIR).catch(() => null);

    if (!buildDirExists) {
        logInfo("Initializing Windows template...");

        await fs.mkdir(BUILD_DIR, {
            recursive: true
        });

        await initWindowsTemplate(pkg.binaryVersion);
    }

    // Discover project automatically.
    logStep("Discovering Windows Project...");

    const csprojPath = await findCsproj(BUILD_DIR);
    const projectDir = path.dirname(csprojPath);

    logSuccess(`Project found: ${csprojPath}`);
    logInfo(`Project directory: ${projectDir}`);

    const webDir = path.join(projectDir, "Web");

    // Copy web assets.
    logStep("Copying Web Assets...");

    await updateAssetsIfNeeded(DIST_DIR, webDir);

    logSuccess("Web assets copied.");

    // Patch project.
    logStep("Patching Windows Project...");

    await patchCsproj(csprojPath);
    await patchMainWindow(isDev, exeName, projectDir);

    logSuccess("Windows project patched.");

    // Build.
    if (isDev) {
        logStep("Running Development Build...");

        await runCommand("dotnet", [
            "build",
            csprojPath,
            "-c",
            "Debug",
            `-p:AssemblyName=${exeName}`,
            "-p:OutputType=WinExe",
            "--nologo"
        ]);

        // Resolve the real output path from MSBuild. Use this in your
        // dev-runner instead of joining projectDir + projectFolderName.
        const targetPath = await getTargetPath(csprojPath, "Debug");
        logInfo(`Built assembly: ${targetPath}`);
        // The executable is the .exe next to the .dll:
        const exePath = targetPath.replace(/\.dll$/i, ".exe");
        logInfo(`Built executable: ${exePath}`);

        logSuccess("Development build completed.");
    } else {
        logStep("Creating Single-File Executable...");

        await fs.mkdir(RELEASE_DIR, {
            recursive: true
        });

        await runCommand("dotnet", [
            "publish",
            csprojPath,
            "-c",
            "Release",
            "-r",
            "win-x64",
            "--self-contained",
            "true",
            "-p:PublishSingleFile=true",
            "-p:IncludeNativeLibrariesForSelfExtract=true",
            "-p:EnableMsixTooling=true",
            "-p:OutputType=WinExe",
            `-p:AssemblyName=${exeName}`,
            "-o",
            RELEASE_DIR
        ]);

        logSuccess(
            `Production executable created in /release/${exeName}.exe`
        );
    }
}