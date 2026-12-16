
import { Client, type SFTPWrapper } from "ssh2";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { loadConfig } from "vaderjs-native/config";
var config = await loadConfig(process.cwd() + "/vaderjs.config.ts")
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

export function connectSSH(config: IOSConfig["remote"]): Promise<Client> {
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
        client.exec(command, (error, stream) => {
            if (error) return reject(error);

            let stdout = "";
            let stderr = "";

            stream.on("data", (data: Buffer) => {
                stdout += data.toString();
            });

            stream.stderr.on("data", (data: Buffer) => {
                stderr += data.toString();
            });

            stream.on("close", (code: number) => {
                if (code !== 0) {
                    reject(
                        new Error(
                            `Remote command failed (${code}):\n${stderr || stdout}`
                        )
                    );
                    return;
                }

                resolve(stdout.trim());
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
                    reject(new Error(`Remote path exists but is not a directory: ${directory}`));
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

                // Some SFTP servers return generic FAILURE if the
                // directory was created already.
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
export type BuildIOSResult = {
    localPath: string;
    remotePath: string;
    bundleId: string;
};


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

        // Stage native template.
        const template = await findIOSTemplate(bin);

        await fs.cp(template, projectDirectory, {
            recursive: true,
        });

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
        type: group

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
                    const relativePath = path.relative(
                        appResources,
                        fullPath
                    );

                    if (entry.isDirectory()) {
                        files.push(
                            ...await getDirectoryFiles(fullPath)
                        );
                    } else {
                        files.push(relativePath);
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

            console.log("Web application copied into iOS resources.");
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
            path.basename(projectRoot)
        );

        const remoteDerivedData = path.posix.join(
            remoteBase,
            "builds",
            "DerivedData"
        );

        console.log("[iOS Paths]", {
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

        console.log("Generating Xcode project...");

        const remoteCommand = [
            `cd ${escapeShell(remoteProject)}`,
            "/usr/local/bin/xcodegen generate",
            [
                "xcodebuild",
                "-project Vader.xcodeproj",
                "-scheme Vader",
                "-destination 'generic/platform=iOS Simulator'",
                `-configuration ${escapeShell(configuration)}`,
                `-derivedDataPath ${escapeShell(remoteDerivedData)}`,
                "CODE_SIGNING_ALLOWED=NO",
                "build",
            ].join(" "),
        ].join(" && ");

        console.log("Running Xcode build on Mac...");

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
            `find ${escapeShell(remoteApp)} -maxdepth 2 -print`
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

        if (!DEVMODE && !downloadedApp.includes("App")) {
            throw new Error(
                "iOS application downloaded without its App resources directory."
            );
        }

        console.log("iOS application downloaded.");

        // Return both paths.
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

