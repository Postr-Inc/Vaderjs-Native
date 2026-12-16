
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";

import { logger } from "../../cli/logger.js";
import runDevServer from "../../cli/web/server.js";
import { loadConfig } from "../../main.js";
import type { Config } from "../../config";

import {
    buildMacOS,
    escapeShell,
    connectSSH,
    executeRemote,
} from "./build.js";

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

    const host = candidates.find(ip =>
        /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    );

    if (!host) {
        throw new Error(
            `Could not detect Windows LAN IPv4 address. Found: ${
                candidates.join(", ") || "none"
            }`
        );
    }

    return host;
}

export async function macDev(bin: string) {
    const config: Config = await loadConfig();

    logger.info("Starting development server...");

    // --------------------------------------------------
    // Start development server
    // --------------------------------------------------

    const devServerPromise = runDevServer({ build: false });

    await devServerPromise;

    const port = config.server.port;

    if (!port) {
        throw new Error("Dev server did not provide its port.");
    }

    const host = getWindowsHostIP();
    const devServerUrl = `http://${host}:${port}`;

    logger.info(`Windows host: ${host}`);
    logger.info(`macOS development URL: ${devServerUrl}`);

    // --------------------------------------------------
    // Resolve remote paths
    // --------------------------------------------------

    const remote = config.platforms?.macos?.remote;

    if (!remote?.host || !remote?.username) {
        throw new Error("macOS remote SSH configuration is missing.");
    }

    const remoteDirectory = remote.remoteDirectory || "VaderBuild";

    const projectName = `${path.basename(process.cwd())}-macos`;

    const remoteProject = path.posix.join(
        remoteDirectory,
        "projects",
        projectName
    );

    const remoteApp = path.posix.join(
        remoteDirectory,
        "builds",
        "MacOSDerivedData",
        "Build",
        "Products",
        "Debug",
        "Vader.app"
    );

    // --------------------------------------------------
    // Remove stale application and project
    // --------------------------------------------------

    logger.step("Cleaning previous macOS development build...");

    const cleanupClient = await connectSSH({
        ...remote,
        password: process.env.VADER_MACOS_PASSWORD ?? remote.password,
    });

    try {
        await executeRemote(
            cleanupClient,
            [
                "pkill -x Vader || true",
                `rm -rf ${escapeShell(remoteApp)}`,
                `rm -rf ${escapeShell(remoteProject)}`,
            ].join(" && ")
        );

        logger.success("Previous macOS build cleaned.");
    } finally {
        cleanupClient.end();
    }

    // --------------------------------------------------
    // Remove stale local artifact
    // --------------------------------------------------

    const localApp = path.join(
        process.cwd(),
        "build",
        "macos",
        "Vader.app"
    );

    await fs.rm(localApp, {
        recursive: true,
        force: true,
    });

    // --------------------------------------------------
    // Build macOS development application
    // --------------------------------------------------

    logger.step("Building macOS development application...");

    const result = await buildMacOS(
        {
            bin,
            projectRoot: process.cwd(),
            distDir: path.resolve(process.cwd(), "dist"),
            config,
            dev: true,
            devServerUrl
        }, 
    );

    logger.success(`macOS app built: ${result.localPath}`);

    // --------------------------------------------------
    // Launch application on remote Mac
    // --------------------------------------------------

    logger.step("Launching macOS application...");

    const launchClient = await connectSSH({
        ...remote,
        password: process.env.VADER_MACOS_PASSWORD ?? remote.password,
    });

    try {
        await executeRemote(
            launchClient,
            `open -n ${escapeShell(result.remotePath)}`
        );

        logger.success("Vader launched on the remote Mac.");
    } finally {
        launchClient.end();
    }

    logger.success(
        `macOS development app ready: ${result.localPath}`
    );

    logger.info(`Development server: ${devServerUrl}`);
    logger.info("Keep this terminal open while developing.");

    // Keep development server alive.
    await devServerPromise;
}
