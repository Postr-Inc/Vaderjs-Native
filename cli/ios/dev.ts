import os from "os";
import { logger } from "../../cli/logger.js";
import runDevServer from "../../cli/web/server.js";
import { buildIOS, BuildIOSOptions } from "./build.js";
import { loadConfig } from "../../main.js";
import type { Config } from "../../config";
import path from "path";
import { escapeShell, connectSSH, executeRemote } from "./build.js";
function getWindowsHostIP(): string {
    const interfaces = os.networkInterfaces();

    const candidates: string[] = [];

    for (const addresses of Object.values(interfaces)) {
        for (const address of addresses ?? []) {
            if (
                address.family === "IPv4" &&
                !address.internal &&
                !address.address.startsWith("169.254.")
            ) {
                candidates.push(address.address);
            }
        }
    }

    // Prefer private LAN addresses over VPN/virtual adapter addresses.
    const host = candidates.find(ip =>
        /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    );

    if (!host) {
        throw new Error(
            `Could not detect Windows LAN IPv4 address. Found: ${candidates.join(", ") || "none"}`
        );
    }

    return host;
}

export async function iosDev(bin: string) {
    const config: Config = await loadConfig();

    logger.info("Starting development server...");

    const devServerPromise = runDevServer({ build: false });

    // This assumes runDevServer resolves with its port.
    const server = await devServerPromise;

    const port = config.server.port

    if (!port) {
        throw new Error(
            "Dev server did not provide its port. Update runDevServer() to return the listening port."
        );
    }

    const host = getWindowsHostIP();
    const devServerUrl = `http://${host}:${port}`;

    logger.info(`Windows host: ${host}`);
    logger.info(`iOS development URL: ${devServerUrl}`);

    const appId = config.app?.id || "com.vaderjs.app";

    logger.step("Building iOS development app...");

    const result = await buildIOS(
        {
            bin,
            projectRoot: process.cwd(),
            distDir: path.resolve(process.cwd(), "dist"),
            config,
        },
        true,
        devServerUrl
    );

    logger.success(`iOS app built: ${result.localPath}`);

    const remote = config.platforms?.ios?.remote;
    const client = await connectSSH({
        ...remote,
        password: process.env.VADER_IOS_PASSWORD ?? remote.password,
    });

    try {
        logger.step("Removing previous iOS installation...");

        await executeRemote(
            client,
            `xcrun simctl uninstall booted ${escapeShell(result.bundleId)} || true`
        );

        logger.step("Installing iOS application...");

        await executeRemote(
            client,
            `xcrun simctl install booted ${escapeShell(result.remotePath)}`
        );


        logger.success("iOS application installed.");

        logger.step("Launching iOS application...");

        const output = await executeRemote(
            client,
            `xcrun simctl launch booted ${escapeShell(result.bundleId)}`
        );
        const plist = await executeRemote(
            client,
            `plutil -p ${escapeShell(path.posix.join(result.remotePath, "Info.plist"))}`
        );

        console.log("[iOS Info.plist]", plist);
        logger.success(`iOS application launched: ${output.trim()}`);
        
    } finally {
        client.end();
    }
    logger.success(`iOS development app built: ${result.localPath}`);

    // Keep the dev server alive.
    await devServerPromise;
}