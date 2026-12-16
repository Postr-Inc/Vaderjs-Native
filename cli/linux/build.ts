import fs from "fs/promises";
import os from "os";
import path from "path";
import { createHash } from "crypto";
import { spawn } from "child_process";

import { loadConfig } from "../../main";
import { Config } from "../../config/index.js";
import { fetchBinary } from "../binaries/fetch.js";
import { generateResources } from "./resources";
import { fileURLToPath } from "url";
// @ts-ignore
import pkg from "../../package.json" assert { type: "json" };

const PROJECT_ROOT = process.cwd();

const DIST_DIR = path.join(PROJECT_ROOT, "dist");

const RELEASE_DIR = path.join(
    PROJECT_ROOT,
    "release",
    "linux"
);
const BUILD_DIR = path.join(PROJECT_ROOT, "build", "linux-src", "linux");
const APPDIR_BIN_DIR = path.join(
    RELEASE_DIR,
    "AppDir",
    "usr",
    "bin"
);

interface LinuxConfig {
    binaryName?: string;
    compiler?: string;
    buildProfile?: "Debug" | "Release";
    pkgConfigPackages?: string[];
    port?: number;
    maintainer?: string;
}

function logStep(message: string) {
    console.log(`\n=== ${message} ===`);
}

function logSuccess(message: string) {
    console.log(`✓ ${message}`);
}

function logInfo(message: string) {
    console.log(`ℹ️ ${message}`);
}

/* --------------------------- Configuration --------------------------- */

function linuxPackageIdentifier(value: string): string {
    const slug = value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "app";

    return slug.startsWith("vaderjs-")
        ? slug
        : `vaderjs-${slug}`;
}

async function getLinuxConfig(): Promise<LinuxConfig> {
    const config: Config = await loadConfig();
    const linuxConfig = (config.platforms?.linux || {}) as LinuxConfig;

    return {
        binaryName: config.app?.name || "app",
        compiler: "g++",
        buildProfile: config.platforms?.linux?.buildProfile || "Release",
        ...linuxConfig,
        port: config.server?.port || 3000,
        pkgConfigPackages: [
            ...new Set([
                "gtk+-3.0",
                "webkit2gtk-4.1",
                "libsoup-3.0",
                "json-glib-1.0",
                "openssl",
                // NOTE: nlohmann_json is intentionally omitted. Ubuntu's
                // nlohmann-json3-dev ships no .pc file; the header lives at
                // /usr/include/nlohmann/json.hpp on the default include path.
                ...(linuxConfig.pkgConfigPackages || [])
            ])
        ]
    };
}

/* --------------------------- Process Utilities --------------------------- */

function runCommand(
    command: string,
    args: string[],
    cwd = PROJECT_ROOT
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            cwd,
            stdio: "inherit"
        });

        child.on("error", reject);

        child.on("close", code => {
            if (code === 0) {
                resolve();
            } else {
                reject(
                    new Error(
                        `${command} exited with code ${code}`
                    )
                );
            }
        });
    });
}

function captureCommand(
    command: string,
    args: string[],
    cwd = PROJECT_ROOT
): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd });

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", data => {
            stdout += data;
        });

        child.stderr.on("data", data => {
            stderr += data;
        });

        child.on("error", reject);

        child.on("close", code => {
            if (code === 0) {
                resolve(stdout.trim());
            } else {
                reject(
                    new Error(
                        stderr || `${command} failed`
                    )
                );
            }
        });
    });
}

/* --------------------------- Template Initialization --------------------------- */

async function copyTemplateTree(sourceDir: string, targetDir: string): Promise<void> {
    await fs.mkdir(targetDir, { recursive: true });

    const entries = await fs.readdir(sourceDir, { withFileTypes: true });
    await Promise.all(entries.map(async entry => {
        if (
            entry.name === ".ready" ||
            entry.name === "webview"
        ) {
            return;
        }

        const source = path.join(sourceDir, entry.name);
        const target = path.join(targetDir, entry.name);

        if (entry.isDirectory()) {
            await copyTemplateTree(source, target);
        } else if (entry.isFile()) {
            await fs.copyFile(source, target);
        } else if (entry.isSymbolicLink()) {
            await fs.symlink(await fs.readlink(source), target);
        } else {
            throw new Error(`Unsupported entry in Linux template: ${source}`);
        }
    }));
}

async function hasLinuxTemplateSource(projectDir: string): Promise<boolean> {
    const candidates = [
        projectDir,
        path.join(projectDir, "linux"),
        path.join(projectDir, "src", "linux")
    ];

    for (const candidate of candidates) {
        try {
            await fs.access(path.join(candidate, "view.cpp"));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }
        }
    }

    return false;
}

async function initLinuxTemplate(projectDir: string) {
    const versionFile = path.join(projectDir, ".vaderjs-binary-version");
    let installedVersion = "";

    try {
        installedVersion = (await fs.readFile(versionFile, "utf8")).trim();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }

    const hasExistingSource = await hasLinuxTemplateSource(projectDir);
    if (installedVersion === pkg.binaryVersion && hasExistingSource) {
        logInfo(`Using existing Linux template (${pkg.binaryVersion}).`);
        return;
    }

    if (!installedVersion && hasExistingSource) {
        // Preserve build directories created before the version marker existed.
        await fs.writeFile(versionFile, `${pkg.binaryVersion}\n`, "utf8");
        logInfo(
            `Keeping existing Linux template and recording version ${pkg.binaryVersion}.`
        );
        return;
    }

    const binaryDir = await fetchBinary(
        "linux",
        pkg.binaryVersion
    );
    logInfo(`Refreshing Linux template from ${binaryDir}`);
    await fs.mkdir(projectDir, { recursive: true });

    // Avoid preserving Linux modes when the project is on a WSL Windows mount.
    await copyTemplateTree(binaryDir, projectDir);
    await fs.writeFile(versionFile, `${pkg.binaryVersion}\n`, "utf8");

    logSuccess(`Linux native template initialized (${pkg.binaryVersion}).`);
}

/* --------------------------- Resource Generation --------------------------- */

async function findNativeProjectDir(rootDir: string): Promise<string> {
    const candidates = [
        rootDir,
        path.join(rootDir, "linux"),
        path.join(rootDir, "src"),
        path.join(rootDir, "linux", "src"),
    ];

    for (const dir of candidates) {
        try {
            await fs.access(path.join(dir, "view.cpp"));
            return dir;
        } catch {
            // Try the next candidate.
        }
    }

    throw new Error(
        `Could not find view.cpp after loading Linux template. Checked:\n${candidates.join("\n")}`
    );
}

/**
 * Embeds the built frontend into C++ resources.
 *
 * Dev builds skip this entirely: the native app navigates to VADER_DEV_URL
 * and the template guards its resource server under `#if !VADER_DEV`, so
 * resources.cpp / resources.h are neither generated nor compiled.
 */
async function embedFrontend(projectDir: string, isDev = false) {
    if (isDev) {
        logInfo("Dev build: skipping frontend embedding (using VADER_DEV_URL).");
        return;
    }

    const indexFile = path.join(DIST_DIR, "index.html");
    await fs.access(indexFile);

    logStep("Embedding frontend resources...");
    logInfo("Generating embedded resources...");

    await generateResources(DIST_DIR, projectDir);

    await fs.access(path.join(projectDir, "resources.h"));
    await fs.access(path.join(projectDir, "resources.cpp"));

    logSuccess("Frontend embedded into C++ resources.");
}

/* --------------------------- Native Compilation --------------------------- */

async function findSystemWebviewIncludeRoot(): Promise<string> {
    const configuredRoot = process.env.WEBVIEW_INCLUDE_DIR;
    const candidates = configuredRoot
        ? [path.resolve(configuredRoot)]
        : ["/usr/local/include", "/usr/include"];

    for (const includeRoot of candidates) {
        try {
            await fs.access(
                path.join(includeRoot, "webview", "webview.h")
            );
            return includeRoot;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                throw error;
            }
        }
    }

    const searched = candidates.join(", ");
    throw new Error(
        `System WebView C++ headers not found (searched: ${searched}). Install webview/webview.h under an include root or set WEBVIEW_INCLUDE_DIR to that root.`
    );
}

 
async function getWindowsHostGateway(): Promise<string> {
    if (process.platform !== "linux") {
        throw new Error(
            "Windows host gateway detection must run inside Linux/WSL."
        );
    }

    const result = await captureCommand(
        "ip",
        ["route", "show", "default"]
    );

    const match = result.match(/\bdefault via ([\d.]+)/);

    if (!match) {
        throw new Error(
            `Unable to detect the WSL host gateway. Default route: ${result || "(empty)"}`
        );
    }

    return match[1];
}


async function compileLinux(
    projectDir: string,
    outputDir: string,
    isDev: boolean
): Promise<string> {
    const config = await getLinuxConfig();

    const sourceCpp = path.join(projectDir, "view.cpp");
    await fs.access(sourceCpp);

    // Only prod needs resources.cpp. Dev uses VADER_DEV_URL and the template
    // guards its resource server under `#if !VADER_DEV`.
    const sourceFiles: string[] = [sourceCpp];
    if (!isDev) {
        const resourcesCpp = path.join(projectDir, "resources.cpp");
        await fs.access(resourcesCpp);
        sourceFiles.push(resourcesCpp);
    }

    const packages = config.pkgConfigPackages || [];

    const flags = await captureCommand(
        "pkg-config",
        ["--cflags", "--libs", ...packages],
        projectDir
    );

    const webviewIncludeRoot = await findSystemWebviewIncludeRoot();

    await fs.mkdir(outputDir, { recursive: true });

    const binaryName = linuxPackageIdentifier(
        config.binaryName || "app"
    );

    const outputBinary = path.join(
        outputDir,
        binaryName
    );

    // Resolve the Windows host only for development builds.
    const devHost = isDev
        ? await getWindowsHostGateway()
        : "";

    const devPort = config.port || 5000;

    const devUrl = isDev
        ? `http://${devHost}:${devPort}`
        : "";

    const args = [
        "-std=c++17",

        config.buildProfile === "Debug"
            ? "-g"
            : "-O2",

        `-I${webviewIncludeRoot}`,

        `-DVADER_DEV=${isDev ? 1 : 0}`,

        `-DVADER_DEV_URL=${JSON.stringify(devUrl)}`,

        ...sourceFiles,

        "-o",
        outputBinary,

        ...flags.split(/\s+/).filter(Boolean)
    ];

    logStep("Compiling C++ application...");

    logInfo(`Compiler: ${config.compiler}`);
    logInfo(`Source files: ${sourceFiles.map(f => path.basename(f)).join(", ")}`);

    if (isDev) {
        logInfo(`Windows host gateway: ${devHost}`);
        logInfo(`Development server URL: ${devUrl}`);
    }

    await runCommand(
        config.compiler || "g++",
        args,
        projectDir
    );

    await fs.chmod(outputBinary, 0o755);

    logSuccess(
        `Native executable compiled: ${outputBinary}`
    );

    return outputBinary;
}

/* --------------------------- Release Publishing --------------------------- */

async function publishLinux(outputBinary: string) {
    await fs.mkdir(APPDIR_BIN_DIR, {
        recursive: true
    });

    const binaryName = path.basename(outputBinary);

    const releaseBinary = path.join(
        APPDIR_BIN_DIR,
        binaryName
    );

    // Overwrite only the final executable.
    // No recursive deletion of the existing release.
    await fs.copyFile(
        outputBinary,
        releaseBinary
    );

    try {
        await fs.chmod(releaseBinary, 0o755);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const isWslWindowsMount =
            process.platform === "linux" &&
            Boolean(process.env.WSL_DISTRO_NAME) &&
            /^\/mnt\/[a-z](?:\/|$)/i.test(path.resolve(releaseBinary));

        if (code !== "EPERM" || !isWslWindowsMount) {
            throw error;
        }

        logInfo(
            "Could not set executable permissions on the WSL Windows mount; installer packages set the executable mode during installation."
        );
    }

    logSuccess(
        `Release executable published: ${releaseBinary}`
    );

    return releaseBinary;
}

interface LinuxPackageDetails {
    name: string;
    displayName: string;
    description: string;
    maintainer: string;
    debVersion: string;
    rpmVersion: string;
    debArch: string;
    rpmArch: string;
    binaryName: string;
}

const PACKAGE_ARCHITECTURES: Record<string, { deb: string; rpm: string }> = {
    x64: { deb: "amd64", rpm: "x86_64" },
    arm64: { deb: "arm64", rpm: "aarch64" },
    arm: { deb: "armhf", rpm: "armv7hl" },
    ia32: { deb: "i386", rpm: "i686" }
};

function packageDetails(
    config: Config,
    linuxConfig: LinuxConfig,
    binaryPath: string
): LinuxPackageDetails {
    const displayName = (
        config.app?.name ||
        linuxConfig.binaryName ||
        "VaderJSApp"
    ).trim() || "VaderJSApp";
    const name = linuxPackageIdentifier(displayName);
    const rawVersion = config.app?.version?.name || "1.0.0";

    if (!/^[0-9][A-Za-z0-9.+~-]*$/.test(rawVersion)) {
        throw new Error(
            `Invalid Linux package version "${rawVersion}". Use a version beginning with a number and containing only letters, numbers, ".", "+", "~", or "-".`
        );
    }

    const architecture = PACKAGE_ARCHITECTURES[process.arch];
    if (!architecture) {
        throw new Error(
            `Linux packages are not configured for architecture "${process.arch}".`
        );
    }

    const description = (
        config.app?.description ||
        `${displayName} desktop application`
    ).replace(/[\r\n\t]+/g, " ").trim();
    const maintainer =
        linuxConfig.maintainer?.replace(/[\r\n\t]+/g, " ").trim() ||
        "Unknown <unknown@example.invalid>";

    return {
        name,
        displayName,
        description,
        maintainer,
        debVersion: rawVersion.replace(/-/g, "~"),
        rpmVersion: rawVersion.replace(/-/g, "."),
        debArch: architecture.deb,
        rpmArch: architecture.rpm,
        binaryName: path.basename(binaryPath)
    };
}

function desktopValue(value: string): string {
    return value
        .replace(/\\/g, "\\\\")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
}

function desktopEntry(details: LinuxPackageDetails): string {
    return [
        "[Desktop Entry]",
        "Type=Application",
        `Name=${desktopValue(details.displayName)}`,
        `Comment=${desktopValue(details.description)}`,
        `Exec=${details.binaryName}`,
        "Terminal=false",
        "Categories=Utility;",
        ""
    ].join("\n");
}

function rpmSpecValue(value: string): string {
    return value
        .replace(/%/g, "%%")
        .replace(/[\r\n\t]+/g, " ")
        .trim();
}

async function commandAvailable(command: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const child = spawn(command, ["--version"], { stdio: "ignore" });

        child.once("error", error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                resolve(false);
            } else {
                reject(error);
            }
        });

        child.once("close", code => resolve(code === 0));
    });
}

async function createDebPackage(
    outputBinary: string,
    releaseDir: string,
    workDir: string,
    details: LinuxPackageDetails
): Promise<string> {
    const packageRoot = path.join(workDir, "deb-root");
    const controlDir = path.join(packageRoot, "DEBIAN");
    const applicationsDir = path.join(
        packageRoot,
        "usr",
        "share",
        "applications"
    );
    const desktopFileName = `${details.name}.desktop`;
    const controlFile = [
        `Package: ${details.name}`,
        `Version: ${details.debVersion}`,
        `Section: utils`,
        "Priority: optional",
        `Architecture: ${details.debArch}`,
        `Maintainer: ${details.maintainer}`,
        `Depends: libc6, libstdc++6, libgcc-s1, libgtk-3-0, libwebkit2gtk-4.1-0, libsoup-3.0-0, libjson-glib-1.0-0, libssl3 | libssl3t64`,
        `Description: ${details.description}`,
        ""
    ].join("\n");
    const packagePath = path.join(
        releaseDir,
        `${details.name}_${details.debVersion}_${details.debArch}.deb`
    );

    await fs.mkdir(controlDir, { recursive: true });
    await fs.mkdir(applicationsDir, { recursive: true });
    await fs.mkdir(path.join(packageRoot, "usr", "bin"), {
        recursive: true
    });
    await fs.copyFile(
        outputBinary,
        path.join(packageRoot, "usr", "bin", details.binaryName)
    );
    await fs.chmod(
        path.join(packageRoot, "usr", "bin", details.binaryName),
        0o755
    );
    await fs.writeFile(path.join(controlDir, "control"), controlFile, "utf8");
    await fs.writeFile(
        path.join(applicationsDir, desktopFileName),
        desktopEntry(details),
        "utf8"
    );

    await runCommand("dpkg-deb", [
        "--build",
        "--root-owner-group",
        packageRoot,
        packagePath
    ]);

    return packagePath;
}

async function createRpmPackage(
    outputBinary: string,
    releaseDir: string,
    workDir: string,
    details: LinuxPackageDetails
): Promise<string> {
    const topDir = path.join(workDir, "rpm");
    const sourceDir = path.join(topDir, "SOURCES");
    const specDir = path.join(topDir, "SPECS");
    const desktopFileName = `${details.name}.desktop`;
    const sourceBinary = path.join(sourceDir, details.binaryName);
    const sourceDesktop = path.join(sourceDir, desktopFileName);
    const specFile = path.join(specDir, `${details.name}.spec`);
    const spec = [
        `Name: ${details.name}`,
        `Version: ${details.rpmVersion}`,
        "Release: 1%{?dist}",
        `Summary: ${rpmSpecValue(details.description)}`,
        "License: LicenseRef-Unknown",
        `BuildArch: ${details.rpmArch}`,
        "Requires: gtk3",
        "Requires: webkit2gtk4.1",
        "Requires: libsoup3",
        "Requires: json-glib",
        "Requires: openssl-libs",
        `Source0: ${details.binaryName}`,
        `Source1: ${desktopFileName}`,
        "",
        `%description`,
        rpmSpecValue(details.description),
        "",
        "%prep",
        "",
        "%build",
        "",
        "%install",
        `install -D -m 0755 "%{SOURCE0}" "%{buildroot}/usr/bin/${details.binaryName}"`,
        `install -D -m 0644 "%{SOURCE1}" "%{buildroot}/usr/share/applications/${desktopFileName}"`,
        "",
        "%files",
        `/usr/bin/${details.binaryName}`,
        `/usr/share/applications/${desktopFileName}`,
        ""
    ].join("\n");

    await fs.mkdir(sourceDir, { recursive: true });
    await fs.mkdir(specDir, { recursive: true });
    await fs.mkdir(path.join(topDir, "BUILD"), { recursive: true });
    await fs.mkdir(path.join(topDir, "BUILDROOT"), { recursive: true });
    await fs.mkdir(path.join(topDir, "RPMS"), { recursive: true });
    await fs.mkdir(path.join(topDir, "SRPMS"), { recursive: true });
    await fs.copyFile(outputBinary, sourceBinary);
    await fs.writeFile(sourceDesktop, desktopEntry(details), "utf8");
    await fs.writeFile(specFile, spec, "utf8");

    await runCommand("rpmbuild", [
        "--define",
        `_topdir ${topDir}`,
        "-bb",
        specFile
    ]);

    const rpmOutputDir = path.join(topDir, "RPMS", details.rpmArch);
    const rpmFiles = (await fs.readdir(rpmOutputDir))
        .filter(file =>
            file.startsWith(`${details.name}-${details.rpmVersion}-1.`) &&
            file.endsWith(".rpm")
        );

    if (rpmFiles.length !== 1) {
        throw new Error(
            `Expected one RPM package in ${rpmOutputDir}, found ${rpmFiles.length}.`
        );
    }

    const packagePath = path.join(releaseDir, rpmFiles[0]);
    await fs.copyFile(path.join(rpmOutputDir, rpmFiles[0]), packagePath);
    return packagePath;
}

async function packageLinux(outputBinary: string): Promise<string[]> {
    const config: Config = await loadConfig();
    const linuxConfig = await getLinuxConfig();
    const details = packageDetails(config, linuxConfig, outputBinary);
    const hasDpkgDeb = await commandAvailable("dpkg-deb");
    const hasRpmBuild = await commandAvailable("rpmbuild");
    const artifacts: string[] = [];

    if (!hasDpkgDeb && !hasRpmBuild) {
        throw new Error(
            "Could not create a Linux installer package: install dpkg-deb (dpkg-dev) and/or rpmbuild (rpm-build), then rerun linux:build."
        );
    }

    if (!linuxConfig.maintainer?.trim()) {
        logInfo(
            "Set platforms.linux.maintainer to your name and email before publishing the Debian package."
        );
    }

    const workDir = await fs.mkdtemp(
        path.join(os.tmpdir(), "vaderjs-linux-packages-")
    );

    try {
        await fs.mkdir(RELEASE_DIR, { recursive: true });

        if (hasDpkgDeb) {
            const debPath = await createDebPackage(
                outputBinary,
                RELEASE_DIR,
                workDir,
                details
            );
            artifacts.push(debPath);
            logSuccess(`Debian package created: ${debPath}`);
        } else {
            logInfo("Skipping .deb: dpkg-deb was not found.");
        }

        if (hasRpmBuild) {
            const rpmPath = await createRpmPackage(
                outputBinary,
                RELEASE_DIR,
                workDir,
                details
            );
            artifacts.push(rpmPath);
            logSuccess(`RPM package created: ${rpmPath}`);
        } else {
            logInfo("Skipping .rpm: rpmbuild was not found.");
        }
    } finally {
        await fs.rm(workDir, { recursive: true, force: true });
    }

    return artifacts;
}

async function findLinuxProjectDir(root: string): Promise<string> {
    const candidates = [
        root,
        path.join(root, "linux"),
        path.join(root, "src", "linux"),
    ];

    for (const dir of candidates) {
        try {
            await fs.access(path.join(dir, "view.cpp"));
            return dir;
        } catch {
            // Try the next candidate.
        }
    }

    throw new Error(
        `Could not find view.cpp in Linux template. Checked:\n${candidates.join("\n")}`
    );
}

/* --------------------------- WSL Orchestration --------------------------- */

const WSL_EXE = "wsl.exe";
const WSL_RESULT_MARKER = "__VADERJS_WSL_RESULT__";

interface WslBuildResult {
    output: string;
}

async function runWslCapture(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(WSL_EXE, args, {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", data => {
            stdout += data.toString();
        });

        child.stderr.on("data", data => {
            stderr += data.toString();
        });

        child.once("error", error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                reject(new Error(
                    "Windows Subsystem for Linux was not found. Install it with: wsl --install -d Ubuntu"
                ));
                return;
            }

            reject(error);
        });

        child.once("close", code => {
            if (code === 0) {
                resolve(stdout.trim());
                return;
            }

            reject(new Error(
                stderr.trim() ||
                stdout.trim() ||
                `WSL exited with code ${code}`
            ));
        });
    });
}

async function getWslDistributions(): Promise<string[]> {
    const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(WSL_EXE, ["--list", "--quiet"], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = Buffer.alloc(0);
        let stderr = "";

        child.stdout.on("data", data => {
            stdout = Buffer.concat([stdout, data]);
        });

        child.stderr.on("data", data => {
            stderr += data.toString();
        });

        child.once("error", error => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                reject(new Error(
                    "WSL is not installed. Install it with: wsl --install -d Ubuntu"
                ));
                return;
            }

            reject(error);
        });

        child.once("close", code => {
            if (code !== 0) {
                reject(new Error(
                    stderr.trim() || "Unable to list WSL distributions."
                ));
                return;
            }

            resolve(stdout.toString("utf16le"));
        });
    });

    return output
        .replace(/\0/g, "")
        .replace(/^\uFEFF/, "")
        .split(/\r?\n/)
        .map(value => value.trim())
        .filter(Boolean);
}

async function getWslBunPath(distro: string): Promise<string> {
    const bunPath = await runWslCapture([
        "--distribution",
        distro,
        "--exec",
        "bash",
        "-lc",
        'if [ -x "$HOME/.bun/bin/bun" ]; then printf "%s" "$HOME/.bun/bin/bun"; elif command -v bun >/dev/null 2>&1; then command -v bun; else exit 127; fi'
    ]);

    if (!bunPath) {
        throw new Error("Bun was not found inside WSL.");
    }

    return bunPath;
}

const REQUIRED_WSL_DISTRO = "Ubuntu-24.04";

async function detectUsableWSL(): Promise<string> {
    const distributions = await getWslDistributions();

    const distro = distributions.find(
        name => name.toLowerCase() === REQUIRED_WSL_DISTRO.toLowerCase()
    );

    console.log(`Detected WSL distributions: ${distributions.join(", ")}`);
    if (!distro) {
        throw new Error(
            `VaderJS Linux builds require ${REQUIRED_WSL_DISTRO}.\n\n` +
            `Installed WSL distributions:\n` +
            `${distributions.length ? distributions.join("\n") : "(none)"}\n\n` +
            `Install the required distribution with:\n` +
            `wsl --install -d ${REQUIRED_WSL_DISTRO}`
        );
    }

    try {
        const bunPath = await getWslBunPath(distro);
        const version = await runWslCapture([
            "--distribution",
            distro,
            "--exec",
            bunPath,
            "--version"
        ]);

        logInfo(`Using ${distro}`);
        logInfo(`Bun version: ${version}`);

        return distro;
    } catch (error) {
        throw new Error(
            `Bun is not installed or could not run inside ${REQUIRED_WSL_DISTRO}.\n\n` +
            `Install Bun inside Ubuntu 24.04:\n` +
            `curl -fsSL https://bun.sh/install | bash\n\n` +
            `Then verify:\n` +
            `~/.bun/bin/bun --version\n\n` +
            `Details: ${(error as Error).message}`
        );
    }
}

async function windowsPathToWsl(
    distro: string,
    windowsPath: string
): Promise<string> {
    return runWslCapture([
        "--distribution",
        distro,
        "--exec",
        "wslpath",
        "-a",
        windowsPath
    ]);
}

async function wslPathToWindows(
    distro: string,
    linuxPath: string
): Promise<string> {
    return runWslCapture([
        "--distribution",
        distro,
        "--exec",
        "wslpath",
        "-w",
        linuxPath
    ]);
}

async function runLinuxBuildInWSL(
    isDev = false
): Promise<string> {
    const distro = await detectUsableWSL();
    const bunPath = await getWslBunPath(distro);

    const linuxModulePath = await windowsPathToWsl(
        distro,
        fileURLToPath(import.meta.url)
    );

    const linuxProjectRoot = await windowsPathToWsl(
        distro,
        PROJECT_ROOT
    );

    logInfo(`Using WSL distribution: ${distro}`);
    logInfo(`Using Bun: ${bunPath}`);

    const workerScript = `
        import { pathToFileURL } from "node:url";

        const modulePath = ${JSON.stringify(linuxModulePath)};
        const projectRoot = ${JSON.stringify(linuxProjectRoot)};
        const isDev = ${JSON.stringify(isDev)};

        try {
            process.chdir(projectRoot);

            const buildModule = await import(
                pathToFileURL(modulePath).href
            );

            if (typeof buildModule.buildLinux !== "function") {
                throw new Error("Could not find the buildLinux export.");
            }

            const output = await buildModule.buildLinux(isDev);

            console.log(
                "${WSL_RESULT_MARKER}" +
                JSON.stringify({ output })
            );
        } catch (error) {
            console.error(error?.stack || error);
            process.exitCode = 1;
        }
    `;

    logStep("Starting Linux build inside WSL");

    const result = await new Promise<WslBuildResult>((resolve, reject) => {
        const child = spawn(
            WSL_EXE,
            [
                "--distribution",
                distro,
                "--exec",
                bunPath,
                "-e",
                workerScript
            ],
            {
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"]
            }
        );

        let stdout = "";
        let stderr = "";

        child.stdout.on("data", data => {
            stdout += data.toString();
        });

        child.stderr.on("data", data => {
            stderr += data.toString();
        });

        child.once("error", reject);

        child.once("close", code => {
            const lines = stdout.split(/\r?\n/);

            const resultLine = lines.find(line =>
                line.startsWith(WSL_RESULT_MARKER)
            );

            const buildLogs = lines.filter(line =>
                !line.startsWith(WSL_RESULT_MARKER)
            ).join("\n").trim();

            if (buildLogs) console.log(buildLogs);
            if (stderr.trim()) console.error(stderr.trim());

            if (code !== 0) {
                reject(new Error(
                    `Linux build inside WSL failed with exit code ${code}.`
                ));
                return;
            }

            if (!resultLine) {
                reject(new Error(
                    "WSL build finished without returning an output path."
                ));
                return;
            }

            try {
                const parsed = JSON.parse(
                    resultLine.slice(WSL_RESULT_MARKER.length)
                ) as WslBuildResult;

                if (!parsed.output) {
                    throw new Error("Empty Linux build output path.");
                }

                resolve(parsed);
            } catch (error) {
                reject(error);
            }
        });
    });

    const windowsOutputPath = await wslPathToWindows(
        distro,
        result.output
    );

    logSuccess(`WSL Linux build completed: ${windowsOutputPath}`);

    return windowsOutputPath;
}

/* --------------------------- Main Build --------------------------- */

export async function buildLinux(isDev = false): Promise<string> {
    /*
     * Windows:
     * Delegate the entire Linux build to WSL.
     */
    if (process.platform === "win32") {
        return runLinuxBuildInWSL(isDev);
    }

    /*
     * Native Linux:
     * Continue using the existing Linux build pipeline.
     */
    if (process.platform !== "linux") {
        throw new Error(
            "Linux native compilation requires Linux or Windows with WSL2."
        );
    }

    logStep(`Linux Build (${isDev ? "Development" : "Production"})`);

    let stagingDir: string | undefined;

    try {
        // Refresh native template on every build.
        await initLinuxTemplate(BUILD_DIR);

        const projectDir = await findLinuxProjectDir(BUILD_DIR);

        // 1. Dev: skip embedding entirely (template uses VADER_DEV_URL).
        // 2. Prod: generate resources.cpp / resources.h and link them.
        await embedFrontend(projectDir, isDev);

        await fs.access(path.join(projectDir, "view.cpp"));

        logInfo(`Using native source: ${projectDir}`);

        let outputDir: string;

        if (isDev) {
            const projectKey = createHash("sha256")
                .update(path.resolve(PROJECT_ROOT))
                .digest("hex")
                .slice(0, 12);

            outputDir = path.join(
                os.tmpdir(),
                "vaderjs-linux-dev",
                projectKey
            );
        } else {
            stagingDir = await fs.mkdtemp(
                path.join(os.tmpdir(), "vaderjs-linux-")
            );

            outputDir = path.join(stagingDir, "output");
        }

        const outputBinary = await compileLinux(
            projectDir,
            outputDir,
            isDev
        );

        if (isDev) {
            logSuccess(
                `Linux development executable built: ${outputBinary}`
            );

            return outputBinary;
        }

        const releaseBinary = await publishLinux(outputBinary);

        logStep("Creating Linux installer packages...");

        await packageLinux(releaseBinary);

        logSuccess("Linux native build completed.");

        return releaseBinary;

    } finally {
        if (stagingDir) {
            await fs.rm(stagingDir, {
                recursive: true,
                force: true
            }).catch(error => {
                logInfo(`Temporary cleanup skipped: ${error.message}`);
            });
        }
    }
}

export default buildLinux;