
import os from "os";
import { logger } from "../../cli/logger.js";
import runDevServer from "../../cli/web/server.js";
import { buildIOS } from "./build.js";
import { loadConfig } from "../config/load.js";
import type { Config } from "../../config";
import path from "path";
import {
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
      `Could not detect Windows LAN IPv4 address. Found: ${candidates.join(", ") || "none"}`
    );
  }

  return host;
}

 
export async function iosDev(bin: string) {
    const config: Config = await loadConfig();

    logger.info("Starting development server...");

    const devServerPromise = runDevServer({ build: false });

    await devServerPromise;

    const port = config.server.port;

    if (!port) {
        throw new Error(
            "Dev server did not provide its port."
        );
    }

    const host = getWindowsHostIP();
    const devServerUrl = `http://${host}:${port}`;

    logger.info(`Windows host: ${host}`);
    logger.info(`iOS development URL: ${devServerUrl}`);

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
        // --------------------------------------------------
        // Prepare simulator
        // --------------------------------------------------

        logger.step("Checking iOS simulators...");

        let bootedDevices = await executeRemote(
            client,
            `xcrun simctl list devices booted`
        );

        let simulatorId: string;

        if (bootedDevices.includes("(Booted)")) {
            const match = bootedDevices.match(
                /\(([A-F0-9-]{36})\)\s+\(Booted\)/i
            );

            if (!match) {
                throw new Error(
                    "A booted simulator was found, but its device ID could not be determined."
                );
            }

            simulatorId = match[1];

            logger.info(`Using existing simulator: ${simulatorId}`);
        } else {
            logger.info("No booted simulator found.");

            logger.step("Finding an available iPhone simulator...");

            const availableDevices = await executeRemote(
                client,
                `xcrun simctl list devices available`
            );

            const match = availableDevices.match(
                /^\s*(iPhone[^\n(]*)\s+\(([A-F0-9-]{36})\)\s+\(Shutdown\)/m
            );

            if (!match) {
                throw new Error(
                    "No available iPhone simulator found. Install an iOS Simulator runtime in Xcode."
                );
            }

            const deviceName = match[1].trim();
            simulatorId = match[2];

            logger.info(`Selected simulator: ${deviceName}`);

            logger.step(`Booting ${deviceName}...`);

            await executeRemote(
                client,
                `xcrun simctl boot ${escapeShell(simulatorId)}`
            );
        }

        logger.step("Waiting for simulator to finish booting...");

        await executeRemote(
            client,
            `xcrun simctl bootstatus ${escapeShell(simulatorId)} -b`
        );

        logger.success("Simulator is ready.");

        // --------------------------------------------------
        // Open Simulator GUI
        // --------------------------------------------------

        logger.step("Opening Simulator window...");

        await executeRemote(
            client,
            `open -a Simulator`
        );

        logger.success("Simulator window opened.");

        // --------------------------------------------------
        // Install application
        // --------------------------------------------------

        logger.step("Removing previous iOS installation...");

        await executeRemote(
            client,
            `xcrun simctl uninstall ${escapeShell(simulatorId)} ${escapeShell(result.bundleId)} || true`
        );

        logger.step("Installing iOS application...");

        await executeRemote(
            client,
            `xcrun simctl install ${escapeShell(simulatorId)} ${escapeShell(result.remotePath)}`
        );

        logger.success("iOS application installed.");

        // --------------------------------------------------
        // Launch application
        // --------------------------------------------------

        logger.step("Launching iOS application...");

        const output = await executeRemote(
            client,
            `xcrun simctl launch ${escapeShell(simulatorId)} ${escapeShell(result.bundleId)}`
        );

        logger.success(
            `iOS application launched: ${output.trim()}`
        );

        // --------------------------------------------------
        // Verify launch
        // --------------------------------------------------

        logger.step("Verifying application launch...");

        await executeRemote(
            client,
            `xcrun simctl spawn ${escapeShell(simulatorId)} launchctl list`
        );

        logger.success("Vader is running in iOS Simulator.");

    } catch (error) {
        logger.error(
            `iOS development failed: ${
                error instanceof Error
                    ? error.message
                    : String(error)
            }`
        );

        throw error;
    } finally {
        client.end();
    }

    logger.success(
        `iOS development app ready: ${result.localPath}`
    );

    // Keep development server alive.
    await devServerPromise;
}

