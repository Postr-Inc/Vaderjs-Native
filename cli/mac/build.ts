
import { Client, type SFTPWrapper } from "ssh2";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

type MacOSConfig = {
    remote: {
        host: string;
        username: string;
        password?: string;
        port?: number;
        remoteDirectory?: string;
    };

    build?: {
        configuration?: "Debug" | "Release";
        architectures?: "universal" | "arm64" | "x86_64";
    };
};

export type BuildMacOSOptions = {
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
            macos?: MacOSConfig;
        };
    };
};

export type BuildMacOSResult = {
    localPath: string;
    remotePath: string;
    bundleId: string;
    artifactType: "app";
    architectures: string[];
};

export function escapeShell(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
}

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

export function connectSSH(
    config: MacOSConfig["remote"]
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

export function executeRemote(
    client: Client,
    command: string
): Promise<string> {
    return new Promise((resolve, reject) => {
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
                if (!stdoutEnded || !stderrEnded || settled) {
                    return;
                }

                settled = true;

                const match = stdout.match(
                    new RegExp(`${marker}(\\d+)\\s*$`)
                );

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

            stream.on("exit", (code, signal) => {
                exitCode = code;
                exitSignal = signal;
                maybeFinish();
            });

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
            if (error) reject(error);
            else resolve(sftp);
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
                            `Remote path is not a directory: ${directory}`
                        )
                    );
                } else {
                    resolve();
                }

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
        } else if (entry.isFile()) {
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

    for (const entry of entries) {
        const remotePath = path.posix.join(
            remote,
            entry.filename
        );

        const localPath = path.join(
            local,
            entry.filename
        );

        if (entry.attrs.isDirectory()) {
            await downloadDirectory(
                sftp,
                remotePath,
                localPath
            );
        } else {
            await new Promise<void>((resolve, reject) => {
                sftp.fastGet(remotePath, localPath, (error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }
    }
}

async function findMacOSTemplate(bin: string): Promise<string> {
    const candidates = [
        path.join(bin, "macos"),
        bin,
        path.join(bin, "Vaderjs-Native-Binaries", "macos"),
    ];

    for (const candidate of candidates) {
        const vaderDirectory = path.join(candidate, "Vader");

        const exists = await fs.stat(vaderDirectory).then(
            stat => stat.isDirectory(),
            () => false
        );

        if (exists) {
            return candidate;
        }
    }

    throw new Error(
        `Could not find macOS template in binary directory: ${bin}`
    );
}

const REMOTE_MACOS_BUILD_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$1"
CONFIGURATION="$2"
DERIVED_DATA="$3"
ARCHITECTURES="$4"

cd "$PROJECT_DIR"

XCODEGEN="$(command -v xcodegen || true)"

if [ -z "$XCODEGEN" ] && [ -x /opt/homebrew/bin/xcodegen ]; then
  XCODEGEN=/opt/homebrew/bin/xcodegen
fi

if [ -z "$XCODEGEN" ] && [ -x /usr/local/bin/xcodegen ]; then
  XCODEGEN=/usr/local/bin/xcodegen
fi

if [ -z "$XCODEGEN" ]; then
  echo "XcodeGen not found." >&2
  exit 1
fi

echo "Using XcodeGen: $XCODEGEN"

"$XCODEGEN" generate

ARCH_FLAGS=()

case "$ARCHITECTURES" in
  universal)
    ARCH_FLAGS+=("ARCHS=arm64 x86_64")
    ARCH_FLAGS+=("ONLY_ACTIVE_ARCH=NO")
    ;;
  arm64)
    ARCH_FLAGS+=("ARCHS=arm64")
    ARCH_FLAGS+=("ONLY_ACTIVE_ARCH=NO")
    ;;
  x86_64)
    ARCH_FLAGS+=("ARCHS=x86_64")
    ARCH_FLAGS+=("ONLY_ACTIVE_ARCH=NO")
    ;;
  *)
    echo "Unsupported architectures: $ARCHITECTURES" >&2
    exit 1
    ;;
esac

echo "Building macOS for: $ARCHITECTURES"

xcodebuild \\
  -project Vader.xcodeproj \\
  -scheme Vader \\
  -destination 'generic/platform=macOS' \\
  -configuration "$CONFIGURATION" \\
  -derivedDataPath "$DERIVED_DATA" \\
  "\${ARCH_FLAGS[@]}" \\
  CODE_SIGNING_ALLOWED=NO \\
  build

APP_PATH="$DERIVED_DATA/Build/Products/$CONFIGURATION/Vader.app"

if [ ! -d "$APP_PATH" ]; then
  echo "Build succeeded but Vader.app was not found: $APP_PATH" >&2
  exit 1
fi

echo "Built application: $APP_PATH"

EXECUTABLE=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$APP_PATH/Contents/Info.plist")

echo "Binary architectures:"
lipo -archs "$APP_PATH/Contents/MacOS/$EXECUTABLE"

`;

export async function buildMacOS(
    {
        bin,
        projectRoot,
        distDir,
        config,
        dev = false,
        devServerUrl,
    }: BuildMacOSOptions
): Promise<BuildMacOSResult> {
    const macos = config.platforms?.macos;

    if (!macos?.remote?.host || !macos.remote.username) {
        throw new Error(
            "Missing macOS remote configuration. Set platforms.macos.remote.host and username."
        );
    }

    if (dev) {
        if (!devServerUrl) {
            throw new Error(
                "Missing macOS development server URL."
            );
        }

        const url = new URL(devServerUrl);

        if (!["http:", "https:"].includes(url.protocol)) {
            throw new Error(
                "Invalid macOS development server URL."
            );
        }
    }

    const password =
        process.env.VADER_MACOS_PASSWORD ??
        macos.remote.password;

    if (!password) {
        throw new Error(
            "Missing macOS SSH password. Set VADER_MACOS_PASSWORD."
        );
    }

    const configuration =
        macos.build?.configuration ?? "Debug";

    const architectures =
        macos.build?.architectures ?? "universal";

    const bundleId =
        config.app?.id ?? "com.vaderjs.app";

    const appName =
        config.app?.name ?? "Vader";

    const version =
        config.app?.version?.name ?? "1.0.0";

    const buildNumber = String(
        config.app?.version?.code ?? 1
    );

    const tempDirectory = await fs.mkdtemp(
        path.join(os.tmpdir(), "vader-macos-")
    );

    const projectDirectory = path.join(
        tempDirectory,
        "macos"
    );

    const appResources = path.join(
        projectDirectory,
        "Vader",
        "Resources",
        "App"
    );

    const outputDirectory = path.join(
        projectRoot,
        "build",
        "macos"
    );

    const outputApp = path.join(
        outputDirectory,
        "Vader.app"
    );

    let client: Client | undefined;

    try {
        console.log("Preparing macOS application build...");

        // ----------------------------
        // Stage native template
        // ----------------------------

        const template = await findMacOSTemplate(bin);

        await fs.cp(template, projectDirectory, {
            recursive: true,
        });

        // ----------------------------
        // Frontend assets
        // ----------------------------

        await fs.rm(appResources, {
            recursive: true,
            force: true,
        });
await fs.mkdir(appResources, {
    recursive: true,
});
        if (dev) {
            console.log(
                "[macOS Dev] Skipping frontend asset copying."
            );

            console.log(
                `[macOS Dev] Server URL: ${devServerUrl}`
            );
        } else {
            const sourceDist = path.resolve(distDir);

            console.log("[macOS Assets] Copying:", sourceDist);

            const distStat = await fs.stat(sourceDist).catch(
                () => null
            );

            if (!distStat?.isDirectory()) {
                throw new Error(
                    `Invalid dist directory: ${sourceDist}`
                );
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

console.log("[macOS] Frontend dist:", sourceDist);
console.log("[macOS] Dist exists:", await fs.stat(sourceDist).then(() => true).catch(() => false));
console.log("[macOS] Dist contents:", await fs.readdir(sourceDist).catch(() => []));

const sourceIndex = path.join(sourceDist, "index.html");

if (!(await fs.stat(sourceIndex).then(() => true).catch(() => false))) {
    throw new Error(
        `Frontend index.html not found: ${sourceIndex}\n` +
        `Make sure the frontend build has completed and distDir points to its output directory.`
    );
}
            const indexPath = path.join(
                appResources,
                "index.html"
            );

            const indexExists = await fs.stat(indexPath).then(
                stat => stat.isFile(),
                () => false
            );

            if (!indexExists) {
                throw new Error(
                    "Frontend dist directory does not contain index.html."
                );
            }

            console.log(
                "Web application copied into macOS resources."
            );
        }

        // ----------------------------
        // Generate XcodeGen project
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
<dict>
</dict>
</plist>`,
    "utf8"
);
 
const projectYml = `
name: Vader

options:
  bundleIdPrefix: com.vaderjs

  deploymentTarget:
    macOS: "13.0"

  createIntermediateGroups: true

targets:
  Vader:
    type: application
    platform: macOS

    sources:
      - path: ./Vader
        excludes:
          - Resources
          - Info.plist
          - Vader.entitlements

      - path: ./Vader/Resources/App
        type: folder

    info:
      path: ./Vader/Info.plist
      properties:
        CFBundleDisplayName: ${JSON.stringify(appName)}
        CFBundleShortVersionString: ${JSON.stringify(version)}
        CFBundleVersion: "${buildNumber}"
        VADER_DEV_MODE: ${dev ? "true" : "false"}
        VADER_DEV_SERVER_URL: ${JSON.stringify(devServerUrl ?? "")}
        NSAppTransportSecurity:
          NSAllowsLocalNetworking: true
          NSAllowsArbitraryLoads: ${dev ? "true" : "false"}

    settings:
      base:
        PRODUCT_NAME: Vader
        PRODUCT_BUNDLE_IDENTIFIER: ${JSON.stringify(bundleId)}
        SWIFT_VERSION: "5.0"

        MACOSX_DEPLOYMENT_TARGET: "13.0"

        ARCHS: "arm64 x86_64"
        ONLY_ACTIVE_ARCH: NO

        SUPPORTED_PLATFORMS: macosx

        GENERATE_INFOPLIST_FILE: YES

        CODE_SIGN_ENTITLEMENTS: ./Vader/Vader.entitlements

        ENABLE_APP_SANDBOX: YES
        CODE_SIGNING_ALLOWED: NO
`;


        await fs.writeFile(
            path.join(projectDirectory, "project.yml"),
            projectYml,
            "utf8"
        );

        // ----------------------------
        // Remote build script
        // ----------------------------

        const localBuildScript = path.join(
            projectDirectory,
            "build-macos.sh"
        );

        await fs.writeFile(
            localBuildScript,
            REMOTE_MACOS_BUILD_SCRIPT,
            "utf8"
        );

        // ----------------------------
        // Connect to remote Mac
        // ----------------------------

        console.log(
            `Connecting to Mac ${macos.remote.host}...`
        );

        client = await connectSSH({
            ...macos.remote,
            password,
        });

        const homeDirectory = await executeRemote(
            client,
            "printf '%s' \"$HOME\""
        );

        const configuredDirectory =
            macos.remote.remoteDirectory ?? "VaderBuild";

        const remoteBase =
            configuredDirectory.startsWith("/")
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
            ) + "-macos"
        );

        const remoteDerivedData = path.posix.join(
            remoteBase,
            "builds",
            "MacOSDerivedData"
        );

        console.log("[macOS Paths]", {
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

        console.log("Uploading macOS project to Mac...");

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

        console.log("macOS project uploaded.");

        // ----------------------------
        // Build
        // ----------------------------

        console.log(
            "Generating Xcode project and building macOS..."
        );

        const remoteBuildScript = path.posix.join(
            remoteProject,
            "build-macos.sh"
        );

        const remoteCommand = [
            `chmod +x ${escapeShell(remoteBuildScript)}`,
            `bash ${escapeShell(remoteBuildScript)} ` +
            `${escapeShell(remoteProject)} ` +
            `${escapeShell(configuration)} ` +
            `${escapeShell(remoteDerivedData)} ` +
            `${escapeShell(architectures)}`,
        ].join(" && ");

        console.log(
            "[macOS Remote Command]",
            remoteCommand
        );

        await executeRemote(client, remoteCommand);

        console.log("macOS Xcode build completed.");

        // ----------------------------
        // Resolve remote .app
        // ----------------------------

        const remoteApp = path.posix.join(
            remoteDerivedData,
            "Build",
            "Products",
            configuration,
            "Vader.app"
        );

        const remoteExecutable = await executeRemote(
            client,
            `/usr/libexec/PlistBuddy -c ` +
            `"Print :CFBundleExecutable" ` +
            `${escapeShell(path.posix.join(remoteApp, "Contents", "Info.plist"))}`
        );

        const remoteArchitectures = await executeRemote(
            client,
            `lipo -archs ${escapeShell(
                path.posix.join(
                    remoteApp,
                    "Contents",
                    "MacOS",
                    remoteExecutable.trim()
                )
            )}`
        );

        console.log(
            "[macOS Architectures]",
            remoteArchitectures
        );

        // ----------------------------
        // Download application
        // ----------------------------

        await fs.mkdir(outputDirectory, {
            recursive: true,
        });

        await fs.rm(outputApp, {
            recursive: true,
            force: true,
        });

        console.log("Downloading compiled macOS application...");

        await downloadDirectory(
            sftp,
            remoteApp,
            outputApp
        );

        
        console.log(
            "macOS application downloaded:",
            outputApp
        );

        return {
            localPath: outputApp,
            remotePath: remoteApp,
            bundleId,
            artifactType: "app",
            architectures: remoteArchitectures
                .trim()
                .split(/\s+/),
        };

    } finally {
        client?.end();

        await fs.rm(tempDirectory, {
            recursive: true,
            force: true,
        });
    }
}
