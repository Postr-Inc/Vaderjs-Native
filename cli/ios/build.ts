import { Client, type SFTPWrapper } from "ssh2";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

type IOSConfig = {
    remote: {
        host: string;
        username: string;
        password?: string;
        port?: number;
        remoteDirectory?: string;
    };
    build?: {
        configuration?: "Debug" | "Release";
        destination?: "simulator" | "device";
    };
};

export type BuildIOSOptions = {
    bin: string;
    projectRoot: string;
    distDir: string;
    dev?: boolean;
    devServerUrl?: string;
    config: {
        app?: {
            id?: string;
            name?: string;
            version?: {
                name?: string;
                code?: number;
            };
        };
        platforms?: {
            ios?: IOSConfig;
        };
    };
};

export type BuildIOSResult = {
    localPath: string;
    remotePath: string;
    bundleId: string;
};

export function getHostIPv4(): string {
    const interfaces = os.networkInterfaces();

    for (const addresses of Object.values(interfaces)) {
        for (const address of addresses ?? []) {
            if (
                address.family === "IPv4" &&
                !address.internal &&
                !address.address.startsWith("169.254.")
            ) {
                return address.address;
            }
        }
    }

    throw new Error("Unable to detect the Windows host IPv4 address.");
}

export function escapeShell(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

export function connectSSH(
    config: IOSConfig["remote"]
): Promise<Client> {
    return new Promise((resolve, reject) => {
        const client = new Client();

        client
            .once("ready", () => resolve(client))
            .once("error", reject)
            .connect({
                host: config.host,
                port: config.port ?? 22,
                username: config.username,
                password: config.password,
                readyTimeout: 20000,
            });
    });
}

/**
 * Execute a command on the remote Mac.
 *
 * Fixes vs. the original:
 *  - We do NOT reject inside the `close` handler while stderr may still be
 *    flushing. We wait for both stdout and stderr to end, and capture the exit
 *    code from the `exit` event.
 *  - We always include stderr/stdout in the rejection so failures are visible.
 *  - We prepend Homebrew / local bin paths to PATH so `xcodegen` and
 *    `xcodebuild` resolve in a non-interactive SSH shell (Apple Silicon
 *    Homebrew lives in /opt/homebrew/bin, not /usr/local/bin).
 */

export function executeRemote(
    client: Client,
    command: string
): Promise<string> {
    return new Promise((resolve, reject) => {
        // Ensure a predictable PATH for non-login SSH shells.
        const marker = "__VADER_REMOTE_EXIT__";

        const wrapped =
            `export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; ` +
            `${command}; ` +
            `__vader_exit=$?; ` +
            `printf '\\n${marker}%s\\n' "$__vader_exit"; ` +
            `exit "$__vader_exit"`;

        client.exec(wrapped, (error, stream) => {
            if (error) {
                reject(error);
                return;
            }

            let stdout = "";
            let stderr = "";
            let exitCode: number | null = null;
            let exitSignal: string | null = null;
            let stdoutEnded = false;
            let stderrEnded = false;
            let settled = false;

            const maybeFinish = () => {
                if (!stdoutEnded || !stderrEnded || settled) return;

                settled = true;

                // Prefer the shell-generated exit marker.
                const markerRegex = new RegExp(
                    `${marker}(\\d+)\\s*$`
                );

                const match = stdout.match(markerRegex);

                const resolvedExitCode = match
                    ? Number(match[1])
                    : exitCode;

                const cleanStdout = stdout
                    .replace(
                        new RegExp(`\\n?${marker}\\d+\\s*$`),
                        ""
                    )
                    .trim();

                if (resolvedExitCode === null) {
                    reject(
                        new Error(
                            `Remote command ended without an exit code.\n` +
                            `COMMAND:\n${command}\n` +
                            `STDERR:\n${stderr}\n` +
                            `STDOUT:\n${cleanStdout}`
                        )
                    );
                    return;
                }

                if (resolvedExitCode !== 0) {
                    reject(
                        new Error(
                            `Remote command failed.\n` +
                            `Exit code: ${resolvedExitCode}\n` +
                            `Signal: ${exitSignal ?? "undefined"}\n` +
                            `COMMAND:\n${command}\n` +
                            `STDERR:\n${stderr}\n` +
                            `STDOUT:\n${cleanStdout}`
                        )
                    );
                    return;
                }

                resolve(cleanStdout);
            };

            stream.on("data", (data: Buffer) => {
                const output = data.toString();
                stdout += output;
                process.stdout.write(`[Mac] ${output}`);
            });

            stream.stderr.on("data", (data: Buffer) => {
                const output = data.toString();
                stderr += output;
                process.stderr.write(`[Mac Error] ${output}`);
            });

            stream.on(
                "exit",
                (code: number | null, signal: string | null) => {
                    exitCode = code;
                    exitSignal = signal;
                    maybeFinish();
                }
            );

            stream.on("end", () => {
                stdoutEnded = true;
                maybeFinish();
            });

            stream.stderr.on("end", () => {
                stderrEnded = true;
                maybeFinish();
            });

            stream.on("error", (err: Error) => {
                if (settled) return;
                settled = true;
                reject(err);
            });

            stream.on("close", () => {
                stdoutEnded = true;
                stderrEnded = true;
                maybeFinish();
            });
        });
    });
}


function getSFTP(client: Client): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
        client.sftp((error, sftp) => {
            if (error) return reject(error);
            resolve(sftp);
        });
    });
}

function remoteMkdir(
    sftp: SFTPWrapper,
    directory: string
): Promise<void> {
    return new Promise((resolve, reject) => {
        sftp.stat(directory, (statError, stats) => {
            if (!statError) {
                if (!stats.isDirectory()) {
                    reject(
                        new Error(
                            `Remote path exists but is not a directory: ${directory}`
                        )
                    );
                    return;
                }

                resolve();
                return;
            }

            sftp.mkdir(directory, (mkdirError) => {
                if (!mkdirError) {
                    resolve();
                    return;
                }

                sftp.stat(directory, (retryError, retryStats) => {
                    if (!retryError && retryStats.isDirectory()) {
                        resolve();
                    } else {
                        reject(mkdirError);
                    }
                });
            });
        });
    });
}

async function uploadDirectory(
    sftp: SFTPWrapper,
    local: string,
    remote: string
): Promise<void> {
    await remoteMkdir(sftp, remote);

    const entries = await fs.readdir(local, {
        withFileTypes: true,
    });

    for (const entry of entries) {
        const localPath = path.join(local, entry.name);
        const remotePath = path.posix.join(remote, entry.name);

        if (entry.isDirectory()) {
            await uploadDirectory(sftp, localPath, remotePath);
            continue;
        }

        if (entry.isFile()) {
            await new Promise<void>((resolve, reject) => {
                sftp.fastPut(localPath, remotePath, (error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }
    }
}

async function downloadDirectory(
    sftp: SFTPWrapper,
    remote: string,
    local: string
): Promise<void> {
    await fs.mkdir(local, { recursive: true });

    const entries = await new Promise<any[]>((resolve, reject) => {
        sftp.readdir(remote, (error, list) => {
            if (error) reject(error);
            else resolve(list);
        });
    });

    console.log(
        `[iOS Download] ${remote}`,
        entries.map((entry) => ({
            name: entry.filename,
            directory: entry.attrs.isDirectory(),
        }))
    );

    for (const entry of entries) {
        const remotePath = path.posix.join(remote, entry.filename);
        const localPath = path.join(local, entry.filename);

        if (entry.attrs.isDirectory()) {
            await downloadDirectory(sftp, remotePath, localPath);
            continue;
        }

        await new Promise<void>((resolve, reject) => {
            sftp.fastGet(remotePath, localPath, (error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    }
}

async function findIOSTemplate(bin: string): Promise<string> {
    const candidates = [
        path.join(bin, "ios"),
        bin,
        path.join(bin, "Vaderjs-Native-Binaries", "ios"),
    ];

    for (const candidate of candidates) {
        const vaderDirectory = path.join(candidate, "Vader");

        if (
            await fs.stat(vaderDirectory).then(
                (stat) => stat.isDirectory(),
                () => false
            )
        ) {
            return candidate;
        }
    }

    throw new Error(
        `Could not find iOS template in binary directory: ${bin}`
    );
}

const REMOTE_BUILD_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$1"
CONFIGURATION="$2"
DERIVED_DATA="$3"

cd "$PROJECT_DIR"

XCODEGEN="$(command -v xcodegen || true)"
if [ -z "$XCODEGEN" ] && [ -x /opt/homebrew/bin/xcodegen ]; then
  XCODEGEN=/opt/homebrew/bin/xcodegen
fi
if [ -z "$XCODEGEN" ] && [ -x /usr/local/bin/xcodegen ]; then
  XCODEGEN=/usr/local/bin/xcodegen
fi
if [ -z "$XCODEGEN" ]; then
  echo "XcodeGen not found. Checked PATH, /opt/homebrew/bin, /usr/local/bin." >&2
  exit 1
fi

echo "Using XcodeGen: $XCODEGEN"
"$XCODEGEN" generate

xcodebuild \\
  -project Vader.xcodeproj \\
  -scheme Vader \\
  -destination 'generic/platform=iOS Simulator' \\
  -configuration "$CONFIGURATION" \\
  -derivedDataPath "$DERIVED_DATA" \\
  CODE_SIGNING_ALLOWED=NO \\
  build
`;

export async function buildIOS(
    {
        bin,
        projectRoot,
        distDir,
        config,
    }: BuildIOSOptions,
    DEVMODE: boolean = false,
    ServerUrl?: string
): Promise<BuildIOSResult> {
    console.log(bin, projectRoot);

    const ios = config.platforms?.ios;

    if (!ios?.remote?.host || !ios.remote.username) {
        throw new Error(
            "Missing iOS remote configuration. Set platforms.ios.remote.host and username."
        );
    }

    if (DEVMODE) {
        if (!ServerUrl) {
            throw new Error("Missing iOS development server URL.");
        }

        const url = new URL(ServerUrl);

        if (!["http:", "https:"].includes(url.protocol)) {
            throw new Error("Invalid iOS development server URL.");
        }
    }

    const password =
        process.env.VADER_IOS_PASSWORD ?? ios.remote.password;

    if (!password) {
        throw new Error(
            "Missing iOS SSH password. Set VADER_IOS_PASSWORD."
        );
    }

    const configuration = ios.build?.configuration ?? "Debug";

    if (ios.build?.destination === "device") {
        throw new Error(
            "Physical iOS device builds are not supported yet. Use destination: simulator."
        );
    }

    const bundleId = config.app?.id ?? "com.vaderjs.app";
    const appName = config.app?.name ?? "Vader";
    const version = config.app?.version?.name ?? "1.0.0";
    const buildNumber = String(config.app?.version?.code ?? 1);

    const tempDirectory = await fs.mkdtemp(
        path.join(os.tmpdir(), "vader-ios-")
    );

    const projectDirectory = path.join(tempDirectory, "ios");

    const appResources = path.join(
        projectDirectory,
        "Vader",
        "Resources",
        "App"
    );

    const outputDirectory = path.join(
        projectRoot,
        "build",
        "ios"
    );

    const outputApp = path.join(
        outputDirectory,
        "Vader.app"
    );

    let client: Client | undefined;

    try {
        console.log("Preparing iOS build...");

        // ----------------------------
        // Stage native template
        // ----------------------------

        const template = await findIOSTemplate(bin);

        await fs.cp(template, projectDirectory, {
            recursive: true,
        });

        // ----------------------------
        // Generate Info.plist
        // ----------------------------

        const infoPlistPath = path.join(
            projectDirectory,
            "Vader",
            "Info.plist"
        );

        await fs.writeFile(
            infoPlistPath,
            `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict/>
</plist>`,
            "utf8"
        );

        // ----------------------------
        // Frontend assets
        // ----------------------------

        await fs.rm(appResources, {
            recursive: true,
            force: true,
        });

        if (DEVMODE) {
            console.log("[iOS Dev] Skipping frontend asset copying.");
            console.log(`[iOS Dev] Server URL: ${ServerUrl}`);
        } else {
            const sourceDist = path.resolve(distDir);

            console.log("[iOS Assets] Copying:", sourceDist);

            const distStat = await fs.stat(sourceDist).catch(() => null);

            if (!distStat?.isDirectory()) {
                throw new Error(`Invalid dist directory: ${sourceDist}`);
            }

            await fs.mkdir(appResources, {
                recursive: true,
            });

            await fs.cp(sourceDist, appResources, {
                recursive: true,
                force: true,
                preserveTimestamps: true,
                verbatimSymlinks: true,
            });

            async function getDirectoryFiles(
                directory: string
            ): Promise<string[]> {
                const entries = await fs.readdir(directory, {
                    withFileTypes: true,
                });

                const files: string[] = [];

                for (const entry of entries) {
                    const fullPath = path.join(directory, entry.name);

                    if (entry.isDirectory()) {
                        files.push(
                            ...await getDirectoryFiles(fullPath)
                        );
                    } else {
                        files.push(
                            path.relative(appResources, fullPath)
                        );
                    }
                }

                return files;
            }

            const copiedFiles = await getDirectoryFiles(appResources);

            console.log(
                `[iOS Assets] Successfully copied ${copiedFiles.length} files.`
            );

            console.log("[iOS Assets] Files:", copiedFiles);

            if (copiedFiles.length === 0) {
                throw new Error(
                    "No files were copied into iOS App resources."
                );
            }

            if (
                !copiedFiles.includes("index.html")
            ) {
                throw new Error(
                    "Frontend dist directory does not contain index.html."
                );
            }

            console.log("Web application copied into iOS resources.");
        }

        // ----------------------------
        // Generate XcodeGen project
        // ----------------------------

        const projectYml = `
name: Vader

options:
  bundleIdPrefix: com.vaderjs
  deploymentTarget:
    iOS: "17.0"

targets:
  Vader:
    type: application
    platform: iOS

    sources:
      - path: ./Vader
        excludes:
          - Resources

      - path: ./Vader/Resources/App
        type: folder
        buildPhase: resources

    info:
      path: Vader/Info.plist
      properties:
        CFBundleDisplayName: ${JSON.stringify(appName)}
        VADER_DEV_MODE: ${DEVMODE}
        VADER_DEV_SERVER_URL: ${JSON.stringify(DEVMODE ? ServerUrl ?? "" : "")}
        NSAppTransportSecurity:
          NSAllowsLocalNetworking: true
          NSAllowsArbitraryLoads: ${DEVMODE ? "true" : "false"}

    settings:
      base:
        PRODUCT_NAME: Vader
        SWIFT_VERSION: "5.0"
        TARGETED_DEVICE_FAMILY: "1,2"
        PRODUCT_BUNDLE_IDENTIFIER: ${JSON.stringify(bundleId)}
        MARKETING_VERSION: ${JSON.stringify(version)}
        CURRENT_PROJECT_VERSION: "${buildNumber}"
        IPHONEOS_DEPLOYMENT_TARGET: "17.0"
        SUPPORTED_PLATFORMS: "iphoneos iphonesimulator"
        CODE_SIGNING_ALLOWED: NO
`;

        await fs.writeFile(
            path.join(projectDirectory, "project.yml"),
            projectYml,
            "utf8"
        );

        // Write the remote build script next to project.yml so it is uploaded
        // with the project and can be run/debugged manually on the Mac.
        const localBuildScript = path.join(
            projectDirectory,
            "build.sh"
        );

        await fs.writeFile(
            localBuildScript,
            REMOTE_BUILD_SCRIPT,
            "utf8"
        );

        // ----------------------------
        // Connect to remote Mac
        // ----------------------------

        console.log(`Connecting to Mac ${ios.remote.host}...`);

        client = await connectSSH({
            ...ios.remote,
            password,
        });

        const homeDirectory = await executeRemote(
            client,
            "printf '%s' \"$HOME\""
        );

        const configuredDirectory =
            ios.remote.remoteDirectory ?? "VaderBuild";

        const remoteBase = configuredDirectory.startsWith("/")
            ? path.posix.normalize(configuredDirectory)
            : path.posix.join(
                homeDirectory,
                configuredDirectory.replace(/^~\/?/, "")
            );

        const remoteProject = path.posix.join(
            remoteBase,
            "projects",
            path.posix.basename(
                projectRoot.replace(/\\/g, "/")
            )
        );

        const remoteDerivedData = path.posix.join(
            remoteBase,
            "builds",
            "DerivedData"
        );

        console.log("[iOS Paths]", {
            homeDirectory,
            remoteBase,
            remoteProject,
            remoteDerivedData,
        });

        await executeRemote(
            client,
            `mkdir -p ${escapeShell(path.posix.dirname(remoteProject))} ${escapeShell(remoteDerivedData)}`
        );

        // ----------------------------
        // Upload project
        // ----------------------------

        console.log("Uploading iOS project to Mac...");

        const sftp = await getSFTP(client);

        await executeRemote(
            client,
            `mkdir -p ${escapeShell(remoteProject)}`
        );

        await uploadDirectory(
            sftp,
            projectDirectory,
            remoteProject
        );

        console.log("iOS project uploaded.");

        // ----------------------------
        // Generate and compile
        // ----------------------------

        console.log("Generating Xcode project and building...");

        const remoteBuildScript = path.posix.join(
            remoteProject,
            "build.sh"
        );

        const remoteCommand = [
            `chmod +x ${escapeShell(remoteBuildScript)}`,
            `bash ${escapeShell(remoteBuildScript)} ${escapeShell(remoteProject)} ${escapeShell(configuration)} ${escapeShell(remoteDerivedData)}`,
        ].join(" && ");

        console.log("[iOS Remote Command]", remoteCommand);

        await executeRemote(client, remoteCommand);

        console.log("Xcode build completed.");

        // ----------------------------
        // Resolve remote .app path
        // ----------------------------

        const remoteApp = path.posix.join(
            remoteDerivedData,
            "Build",
            "Products",
            `${configuration}-iphonesimulator`,
            "Vader.app"
        );

        const remoteAppContents = await executeRemote(
            client,
            `find ${escapeShell(remoteApp)} -maxdepth 3 -print`
        );

        console.log("[iOS Compiled App]", remoteAppContents);

        // ----------------------------
        // Download compiled application
        // ----------------------------

        await fs.mkdir(outputDirectory, {
            recursive: true,
        });

        await fs.rm(outputApp, {
            recursive: true,
            force: true,
        });

        console.log("Downloading compiled iOS application...");

        await downloadDirectory(
            sftp,
            remoteApp,
            outputApp
        );

        const downloadedApp = await fs.readdir(outputApp);

        console.log("[iOS Downloaded App]", downloadedApp);

        if (!DEVMODE) {
            const indexPath = path.join(
                outputApp,
                "App",
                "index.html"
            );

            const indexExists = await fs.stat(indexPath).then(
                (stat) => stat.isFile(),
                () => false
            );

            if (!indexExists) {
                throw new Error(
                    `iOS application is missing App/index.html. Downloaded entries: ${downloadedApp.join(", ")}`
                );
            }
        }

        console.log("iOS application downloaded.");

        return {
            localPath: outputApp,
            remotePath: remoteApp,
            bundleId,
        };
    } finally {
        client?.end();

        await fs.rm(tempDirectory, {
            recursive: true,
            force: true,
        });
    }
}