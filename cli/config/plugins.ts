import { logger } from "../logger";
import type { Config } from "../../config";

export interface VaderAPI {
  runCommand: (cmd: string | string[]) => Promise<void>;
  injectHTML: (content: string) => void;
  log: {
    warn: (msg: string) => void;
    info: (msg: string) => void;
    success: (msg: string) => void;
    step: (msg: string) => void;
  };
  getProjectRoot: () => string;
  getDistDir: () => string;
  getPublicDir: () => string;
}

export function createVaderAPI(opts: {
  projectRoot: string;
  distDir: string;
  publicDir: string;
  htmlInjections: string[];
}): VaderAPI {
  return {
    runCommand: async (cmd) => {
      if (typeof cmd === "string") cmd = cmd.split(" ");
      const p = Bun.spawn(cmd);
      await p.exited;
    },
    injectHTML: (content) => opts.htmlInjections.push(content),
    log: {
      warn: (msg) => logger.warn(msg),
      info: (msg) => logger.info(msg),
      success: (msg) => logger.success(msg),
      step: (msg) => logger.step(msg),
    },
    getProjectRoot: () => opts.projectRoot,
    getDistDir: () => opts.distDir,
    getPublicDir: () => opts.publicDir,
  };
}

export async function runPluginHook(
  config: Config,
  api: VaderAPI,
  hookName: string
): Promise<void> {
  if (!config.plugins) return;
  await Promise.all(
    config.plugins.map(async (plugin) => {
      if (typeof plugin[hookName] === "function") {
        try {
          await plugin[hookName](api);
        } catch (e) {
          logger.error(
            `Plugin hook error (${hookName} in ${plugin.name || "anonymous"}):`,
            e
          );
        }
      }
    })
  );
}