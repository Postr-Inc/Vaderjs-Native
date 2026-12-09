import { logger } from "../logger";
import type { Config } from "../../config";

export async function addPlugin(name: string): Promise<void> {
  logger.info(`Adding plugin: ${name}`);
  logger.warn("Plugin addition not yet implemented");
}

export async function removePlugin(name: string): Promise<void> {
  logger.info(`Removing plugin: ${name}`);
  logger.warn("Plugin removal not yet implemented");
}

export async function listPlugins(config: Config): Promise<void> {
  logger.info("Currently installed plugins:");
  if (config.plugins && config.plugins.length > 0) {
    config.plugins.forEach((p, i) => logger.info(`  ${i + 1}. ${p.name || "Unnamed plugin"}`));
  } else {
    logger.info("  No plugins installed.");
  }
}