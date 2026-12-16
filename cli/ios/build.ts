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

    /**
     * Required when production=true.
     */
    signing?: {
        /** Apple Developer Team ID, e.g. "ABCDE12345" */
        teamId: string;

        /**
         * "automatic" (recommended): only teamId + App Store Connect API key needed.
         * "manual": requires p12Path + provisioningProfilePath.
         */
        mode?: "automatic" | "manual";

        /** manual mode: local .p12 path */
        p12Path?: string;
        /** manual mode: .p12 password */
        p12Password?: string;
        /** manual mode: .mobileprovision path */
        provisioningProfilePath?: string;
    };

    /**
     * Optional: upload exported IPA to TestFlight.
     */
    testflight?: {
        upload?: boolean;
        /** App Store Connect API Key (.p8) local path */
        apiKeyPath?: string;
        /** Key ID */
        apiKeyId?: string;
        /** Issuer ID */
        apiIssuerId?: string;
    };
};

export type BuildIOSOptions = {
    bin: string;
    projectRoot: string;
    distDir: string;
    dev?: boolean;
    devServerUrl?: string;

    /**
     * true  = device Release + code signing + Archive + export IPA (optionally upload to TestFlight)
     * false = Simulator Debug unsigned .app (default)
     */
    production?: boolean;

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

    /** "ipa" when production=true, "app" when production=false */
    artifactType: "app" | "ipa";

    /** Only present when production=true */
    ipaPath?: string;

    /** Whether the IPA was uploaded to TestFlight */
    uploadedToTestFlight?: boolean;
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

const REMOTE_PRODUCTION_BUILD_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$1"
CONFIGURATION="$2"
DERIVED_DATA="$3"
TEAM_ID="$4"
SIGNING_MODE="$5"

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

ARCHIVE_PATH="$DERIVED_DATA/Vader.xcarchive"
EXPORT_PATH="$DERIVED_DATA/ipa"

rm -rf "$ARCHIVE_PATH" "$EXPORT_PATH"
mkdir -p "$EXPORT_PATH"

if [ "$SIGNING_MODE" = "automatic" ]; then
  xcodebuild archive \\
    -project Vader.xcodeproj \\
    -scheme Vader \\
    -destination 'generic/platform=iOS' \\
    -configuration "$CONFIGURATION" \\
    -archivePath "$ARCHIVE_PATH" \\
    -allowProvisioningUpdates \\
    CODE_SIGN_STYLE=Automatic \\
    DEVELOPMENT_TEAM="$TEAM_ID" \\
    CODE_SIGNING_ALLOWED=YES
else
  xcodebuild archive \\
    -project Vader.xcodeproj \\
    -scheme Vader \\
    -destination 'generic/platform=iOS' \\
    -configuration "$CONFIGURATION" \\
    -archivePath "$ARCHIVE_PATH" \\
    CODE_SIGN_STYLE=Manual \\
    DEVELOPMENT_TEAM="$TEAM_ID" \\
    CODE_SIGNING_ALLOWED=YES
fi

echo "Archive created at $ARCHIVE_PATH"
`;

function buildExportOptionsPlist(
    teamId: string,
    upload: boolean
): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>${upload ? "upload" : "export"}</string>
  <key>teamID</key>
  <string>${teamId}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>uploadSymbols</key>
  <true/>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>compileBitcode</key>
  <false/>
</dict>
</plist>`;
}

export async function buildIOS(
    {
        bin,
        projectRoot,
        distDir,
        config,
        production = false,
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

    const isProduction = production === true;

    const configuration = isProduction
        ? "Release"
        : ios.build?.configuration ?? "Debug";

    if (isProduction) {
        if (!ios.signing?.teamId) {
            throw new Error(
                "production=true requires platforms.ios.signing.teamId."
            );
        }

        if (
            ios.signing.mode === "manual" &&
            (!ios.signing.p12Path || !ios.signing.provisioningProfilePath)
        ) {
            throw new Error(
                "manual signing requires p12Path and provisioningProfilePath."
            );
        }
    }

    if (ios.build?.destination === "device" && !isProduction) {
        throw new Error(
            "Physical iOS device builds require production=true. Use production: true for device/IPA builds."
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

    const outputIpa = path.join(
        outputDirectory,
        "Vader.ipa"
    );

    let client: Client | undefined;

    try {
        console.log(
            isProduction
                ? "Preparing iOS production build (device/IPA)..."
                : "Preparing iOS simulator build..."
        );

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

            if (!copiedFiles.includes("index.html")) {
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
        SUPPORTED_PLATFORMS: ${isProduction ? '"iphoneos"' : '"iphoneos iphonesimulator"'}
        CODE_SIGNING_ALLOWED: ${isProduction ? "YES" : "NO"}
        ${isProduction && ios.signing?.teamId ? `DEVELOPMENT_TEAM: ${JSON.stringify(ios.signing.teamId)}` : ""}
        ${isProduction ? `CODE_SIGN_STYLE: ${ios.signing?.mode === "manual" ? "Manual" : "Automatic"}` : ""}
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
            isProduction ? "build-production.sh" : "build.sh"
        );

        await fs.writeFile(
            localBuildScript,
            isProduction
                ? REMOTE_PRODUCTION_BUILD_SCRIPT
                : REMOTE_BUILD_SCRIPT,
            "utf8"
        );

        if (isProduction) {
            const shouldUpload = ios.testflight?.upload === true;

            await fs.writeFile(
                path.join(projectDirectory, "ExportOptions.plist"),
                buildExportOptionsPlist(
                    ios.signing!.teamId,
                    shouldUpload
                ),
                "utf8"
            );
        }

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
        // Production: upload signing assets (manual mode)
        // ----------------------------

        if (isProduction && ios.signing?.mode === "manual") {
            const sftpPre = await getSFTP(client);

            const signingDir = path.posix.join(
                remoteProject,
                "signing"
            );

            await remoteMkdir(sftpPre, signingDir);

            const remoteP12 = path.posix.join(
                signingDir,
                "cert.p12"
            );

            const remoteProfile = path.posix.join(
                signingDir,
                "profile.mobileprovision"
            );

            await new Promise<void>((resolve, reject) => {
                sftpPre.fastPut(
                    ios.signing!.p12Path!,
                    remoteP12,
                    (err) => (err ? reject(err) : resolve())
                );
            });

            await new Promise<void>((resolve, reject) => {
                sftpPre.fastPut(
                    ios.signing!.provisioningProfilePath!,
                    remoteProfile,
                    (err) => (err ? reject(err) : resolve())
                );
            });

            const p12Password = ios.signing.p12Password ?? "";

            await executeRemote(
                client,
                `security create-keychain -p "" vader-sign.keychain || true && ` +
                `security unlock-keychain -p "" vader-sign.keychain && ` +
                `security import ${escapeShell(remoteP12)} ` +
                `-k vader-sign.keychain -P ${escapeShell(p12Password)} -T /usr/bin/codesign && ` +
                `security set-key-partition-list -S apple-tool:,apple: -k "" vader-sign.keychain && ` +
                `mkdir -p "$HOME/Library/MobileDevice/Provisioning Profiles" && ` +
                `cp ${escapeShell(remoteProfile)} ` +
                `"$HOME/Library/MobileDevice/Provisioning Profiles/"`
            );
        }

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

        if (isProduction) {
            // ----------------------------
            // Production: Archive
            // ----------------------------

            console.log("Generating Xcode project and archiving...");

            const remoteBuildScript = path.posix.join(
                remoteProject,
                "build-production.sh"
            );

            const remoteCommand = [
                `chmod +x ${escapeShell(remoteBuildScript)}`,
                `bash ${escapeShell(remoteBuildScript)} ` +
                `${escapeShell(remoteProject)} ` +
                `${escapeShell(configuration)} ` +
                `${escapeShell(remoteDerivedData)} ` +
                `${escapeShell(ios.signing!.teamId)} ` +
                `${escapeShell(ios.signing!.mode ?? "automatic")}`,
            ].join(" && ");

            console.log("[iOS Remote Command]", remoteCommand);

            await executeRemote(client, remoteCommand);

            console.log("Xcode archive completed.");

            // ----------------------------
            // Production: Export / Upload
            // ----------------------------

            const shouldUpload = ios.testflight?.upload === true;

            if (
                shouldUpload &&
                (!ios.testflight?.apiKeyPath ||
                    !ios.testflight?.apiKeyId ||
                    !ios.testflight?.apiIssuerId)
            ) {
                throw new Error(
                    "testflight.upload=true requires apiKeyPath, apiKeyId, and apiIssuerId."
                );
            }

            let exportArgs =
                `xcodebuild -exportArchive ` +
                `-archivePath ${escapeShell(
                    path.posix.join(remoteDerivedData, "Vader.xcarchive")
                )} ` +
                `-exportPath ${escapeShell(
                    path.posix.join(remoteDerivedData, "ipa")
                )} ` +
                `-exportOptionsPlist ${escapeShell(
                    path.posix.join(remoteProject, "ExportOptions.plist")
                )} ` +
                `-allowProvisioningUpdates`;

            if (
                shouldUpload &&
                ios.testflight?.apiKeyPath &&
                ios.testflight?.apiKeyId &&
                ios.testflight?.apiIssuerId
            ) {
                const sftpKey = await getSFTP(client);

                const remoteKey = path.posix.join(
                    remoteProject,
                    "AuthKey.p8"
                );

                await new Promise<void>((resolve, reject) => {
                    sftpKey.fastPut(
                        ios.testflight!.apiKeyPath!,
                        remoteKey,
                        (err) => (err ? reject(err) : resolve())
                    );
                });

                exportArgs +=
                    ` -authenticationKeyPath ${escapeShell(remoteKey)}` +
                    ` -authenticationKeyID ${escapeShell(ios.testflight.apiKeyId)}` +
                    ` -authenticationKeyIssuerID ${escapeShell(ios.testflight.apiIssuerId)}`;
            }

            console.log("[iOS Export]", exportArgs);

            await executeRemote(client, exportArgs);

            console.log(
                shouldUpload
                    ? "IPA exported and upload to TestFlight requested."
                    : "IPA exported."
            );

            // ----------------------------
            // Download IPA
            // ----------------------------

            const remoteIpaPath = path.posix.join(
                remoteDerivedData,
                "ipa",
                "Vader.ipa"
            );

            await fs.mkdir(outputDirectory, {
                recursive: true,
            });

            await fs.rm(outputIpa, {
                force: true,
            });

            console.log("Downloading compiled IPA...");

            const sftpDl = await getSFTP(client);

            await new Promise<void>((resolve, reject) => {
                sftpDl.fastGet(remoteIpaPath, outputIpa, (err) => {
                    if (err) reject(err);
                    else resolve();
                });
            });

            console.log("IPA downloaded:", outputIpa);

            return {
                localPath: outputIpa,
                remotePath: remoteIpaPath,
                bundleId,
                artifactType: "ipa",
                ipaPath: outputIpa,
                uploadedToTestFlight: shouldUpload,
            };
        }

        // ----------------------------
        // Simulator: Generate and compile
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
            artifactType: "app",
        };
    } finally {
        client?.end();

        await fs.rm(tempDirectory, {
            recursive: true,
            force: true,
        });
    }
}