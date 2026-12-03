
import fs from "fs/promises";
import os from "os";
import path from "path";
import { spawn } from "child_process";

import { loadConfig } from "../../main";
import { Config } from "../../config/index.js";
import { fetchBinary } from "../binaries/fetch.js";
import { generateResources } from "./resources";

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

async function getLinuxConfig(): Promise<LinuxConfig> {
    const config: Config = await loadConfig();

    return {
        binaryName: config.app?.name || "VaderJSApp",
        compiler: "g++",
        buildProfile: config.platforms?.linux?.buildProfile || "Release",
        port: config.server.port || 5000,

        pkgConfigPackages: [
            "gtk+-3.0",
            "webkit2gtk-4.1",
            "libsoup-3.0"
        ],

        ...((config.platforms?.linux || {}) as LinuxConfig)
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

async function initLinuxTemplate(projectDir: string) {

    const binaryDir = await fetchBinary(
        "linux",
        pkg.binaryVersion
    );
 

    logInfo(`Linux template: ${binaryDir}`);

    await fs.mkdir(projectDir, {
        recursive: true
    });

    // Copy the original template into a fresh workspace.
    await fs.cp(binaryDir, projectDir, {
        recursive: true
    });

    logSuccess("Linux native template initialized.");
}

/* --------------------------- Native Source Patching --------------------------- */

async function patchNativeSource(projectDir: string) {

    const config: Config = await loadConfig();

    const sourceCpp = path.join(
        projectDir,
        "view.cpp"
    );

    let source = await fs.readFile(
        sourceCpp,
        "utf8"
    );

    const title = config.app?.name || "VaderJS App";

    const escapeCppString = (value: string) =>
        value
            .replace(/\\/g, "\\\\")
            .replace(/"/g, '\\"')
            .replace(/\n/g, "\\n")
            .replace(/\r/g, "\\r");

    const escapedTitle = escapeCppString(title);

    // Replace template placeholder if present.
    if (source.includes("$title")) {

        source = source.replace(
            /\$title/g,
            escapedTitle
        );

    } else {

        // Otherwise patch the existing set_title call.
        source = source.replace(
            /w\.set_title\s*\(\s*"[^"]*"\s*\)\s*;/,
            `w.set_title("${escapedTitle}");`
        );

    }

    if (source.includes("$title")) {
        throw new Error(
            "Failed to replace the application title."
        );
    }

    await fs.writeFile(
        sourceCpp,
        source,
        "utf8"
    );

    logSuccess("Native C++ source patched.");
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
async function embedFrontend(projectDir: string, isDev = false) {

    const indexFile = path.join(
        DIST_DIR,
        "index.html"
    );

    await fs.access(indexFile);

    logStep("Embedding frontend resources...");
 
    if(!isDev) {
        logInfo("Generating embedded resources...");
        await generateResources(
        DIST_DIR,
        projectDir
    );
    }
     

    await fs.access(
        path.join(projectDir, "resources.cpp")
    );

    await fs.access(
        path.join(projectDir, "resources.h")
    );

    logSuccess("Frontend embedded into C++ resources.");
}

/* --------------------------- Native Compilation --------------------------- */

async function compileLinux(
    projectDir: string,
    outputDir: string
): Promise<string> {

    const config = await getLinuxConfig();

    const sourceCpp = path.join(
        projectDir,
        "view.cpp"
    );

    const resourcesCpp = path.join(
        projectDir,
        "resources.cpp"
    );

    await fs.access(sourceCpp);
    await fs.access(resourcesCpp);

    const packages = config.pkgConfigPackages || [];

    const flags = await captureCommand(
        "pkg-config",
        [
            "--cflags",
            "--libs",
            ...packages
        ],
        projectDir
    );

    const webviewIncludeDir = path.join(
        projectDir,
        "webview",
        "core",
        "include"
    );

    await fs.access(
        path.join(webviewIncludeDir, "webview.h")
    );

    await fs.mkdir(outputDir, {
        recursive: true
    });

    const binaryName = (
        config.binaryName || "VaderJSApp"
    ).replace(/[^a-zA-Z0-9_-]/g, "-");

    const outputBinary = path.join(
        outputDir,
        binaryName
    );

  const devUrl = `http://localhost:${config.port || 5000}`;

const args = [
    "-std=c++17",

    config.buildProfile === "Debug"
        ? "-g"
        : "-O2",

    `-I${webviewIncludeDir}`,

    `-DVADER_DEV=${config.buildProfile === "Debug" ? 1 : 0}`,

    `-DVADER_DEV_URL=${JSON.stringify(devUrl)}`,

    sourceCpp,
    resourcesCpp,

    "-o",
    outputBinary,

    ...flags.split(/\s+/).filter(Boolean)
];

    logStep("Compiling C++ application...");

    logInfo(`Compiler: ${config.compiler}`);

    await runCommand(
        config.compiler || "g++",
        args,
        projectDir
    );

    await fs.chmod(
        outputBinary,
        0o755
    );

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

    await fs.chmod(
        releaseBinary,
        0o755
    );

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
    const name = displayName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "vaderjs-app";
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
        `Depends: libc6, libstdc++6, libgcc-s1, libgtk-3-0, libwebkit2gtk-4.1-0, libsoup-3.0-0`,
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
/* --------------------------- Main Build --------------------------- */

 export async function buildLinux(isDev = false) {
    if (process.platform !== "linux") {
        throw new Error(
            "Linux native compilation requires a Linux build environment."
        );
    }

    logStep(`Linux Build (${isDev ? "Development" : "Production"})`);

    let stagingDir: string | undefined;

    try {
        // Refresh native template on every build.
        await initLinuxTemplate(BUILD_DIR);

        const projectDir =  await findLinuxProjectDir(BUILD_DIR);

        await embedFrontend(projectDir, isDev);
        await fs.access(path.join(projectDir, "view.cpp"));

        logInfo(`Using native source: ${projectDir}`);

        await fs.access(path.join(DIST_DIR, "index.html"));

        stagingDir = await fs.mkdtemp(
            path.join(os.tmpdir(), "vaderjs-linux-")
        );

        const stagingOutputDir = path.join(stagingDir, "output");

        logStep("Patching native source...");
        await patchNativeSource(projectDir);
 

        const outputBinary = await compileLinux(
            projectDir,
            stagingOutputDir
        );

        const releaseBinary = await publishLinux(outputBinary);

        if (!isDev) {
            logStep("Creating Linux installer packages...");
            await packageLinux(releaseBinary);
        }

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
