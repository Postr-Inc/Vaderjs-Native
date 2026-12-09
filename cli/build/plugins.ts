import fs from "fs/promises";
import path from "path";
import { logger } from "../logger";

export function publicAssetPlugin(publicDir: string) {
  return {
    name: "public-asset-replacer",
    setup(build: any) {
      build.onLoad({ filter: /\.(js|ts|jsx|tsx|html)$/ }, async (args: any) => {
        const stat = await fs.stat(args.path).catch(() => null);
        if (!stat) return null;

        let code = await fs.readFile(args.path, "utf8");
        const matches = [...code.matchAll(/\{\{public:(.+?)\}\}/g)];
        const processed = await Promise.all(
          matches.map(async (match) => {
            const rel = match[1].trim();
            const abs = path.join(publicDir, rel);
            try {
              await fs.access(abs);
              return { match: match[0], replacement: "/" + rel.replace(/\\/g, "/") };
            } catch {
              logger.warn(`Public asset not found: ${rel}`);
              return { match: match[0], replacement: rel };
            }
          })
        );
        for (const { match, replacement } of processed) code = code.replace(match, replacement);
        return { contents: code, loader: getLoader(args.path) };
      });
    },
  };
}

export function externalVaderPlugin() {
  return {
    name: "external-vader",
    setup(build: any) {
      build.onResolve({ filter: /^vaderjs/ }, (args: any) => ({
        path: args.path,
        external: true,
      }));
    },
  };
}

export function getLoader(filepath: string): string {
  if (filepath.endsWith(".html")) return "text";
  if (filepath.endsWith(".tsx")) return "tsx";
  if (filepath.endsWith(".jsx")) return "jsx";
  if (filepath.endsWith(".ts")) return "ts";
  return "js";
}