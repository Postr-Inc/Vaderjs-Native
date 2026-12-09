import fs from "fs/promises";
import path from "path";
import type { Config } from "../../config";

const configCache = new Map<string, { config: Config; mtime: number }>();

export async function loadConfig(projectDir?: string): Promise<Config> {
  projectDir = projectDir || process.cwd();
  const configKey = `config-${projectDir}`;

  const configPathJs = path.join(projectDir, "vaderjs.config.js");
  const configPathTs = path.join(projectDir, "vaderjs.config.ts");

  let configPath: string | null = null;
  let stat: any = null;

  try {
    stat = await fs.stat(configPathTs);
    configPath = configPathTs;
  } catch {
    try {
      stat = await fs.stat(configPathJs);
      configPath = configPathJs;
    } catch {
      return {};
    }
  }

  if (stat && configPath) {
    const cached = configCache.get(configKey);
    if (cached && cached.mtime === stat.mtimeMs) return cached.config;

    const userConfig = (await import(`file://${configPath}`)).default;
    configCache.set(configKey, { config: userConfig, mtime: stat.mtimeMs });
    return userConfig;
  }

  return {};
}

export function defineConfig(config: Config): Config {
  return config;
}

export type { Config };