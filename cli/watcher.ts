import fsSync from "fs";
import path from "path";
import { logger } from "./logger";

export class FileWatcher {
  private watchers: Map<string, any>;
  private onChangeCallbacks: Array<(filePath: string) => void>;
  private isRebuilding: boolean;
  private lastRebuildTime: number;
  private readonly REBUILD_COOLDOWN = 1000;
  private readonly ignored: string[];

  constructor(opts: { projectRoot: string; distDir: string; tempSrcDir: string }) {
    this.watchers = new Map();
    this.onChangeCallbacks = [];
    this.isRebuilding = false;
    this.lastRebuildTime = 0;
    this.ignored = [
      path.normalize(opts.distDir),
      path.normalize("node_modules"),
      path.normalize(".git"),
      path.normalize(opts.tempSrcDir),
    ];
  }

  shouldIgnorePath(filePath: string): boolean {
    const normalized = path.normalize(filePath);
    return this.ignored.some((frag) => normalized.includes(frag));
  }

  async watchDirectory(dirPath: string, recursive = true): Promise<void> {
    if (this.shouldIgnorePath(dirPath) || !fsSync.existsSync(dirPath)) return;

    try {
      if (this.watchers.has(dirPath)) {
        try { this.watchers.get(dirPath).close(); } catch {}
      }

      const watcher = fsSync.watch(dirPath, { recursive }, (_evt, filename) => {
        if (!filename) return;
        const changed = path.normalize(path.join(dirPath, filename));
        if (this.shouldIgnorePath(changed)) return;
        if (!this.shouldTriggerRebuild(changed)) return;

        logger.info(`File changed: ${path.relative(process.cwd(), changed)}`);

        const now = Date.now();
        if (!this.isRebuilding && now - this.lastRebuildTime > this.REBUILD_COOLDOWN) {
          this.triggerChange(changed);
        } else if (this.isRebuilding) {
          logger.info("Skipping rebuild - already rebuilding");
        } else {
          logger.info("Skipping rebuild - cooldown period");
        }
      });

      watcher.on("error", (err: Error) => {
        logger.warn(`Watcher error on ${dirPath}:`, err.message);
      });

      this.watchers.set(dirPath, watcher);
      logger.info(`Watching directory: ${path.relative(process.cwd(), dirPath)}`);
    } catch (err: any) {
      logger.warn(`Could not watch directory ${dirPath}:`, err.message);
    }
  }

  shouldTriggerRebuild(filePath: string): boolean {
    const ext = path.extname(filePath).toLowerCase();
    const exts = [".js", ".jsx", ".ts", ".tsx", ".css", ".html", ".json"];
    return exts.includes(ext) || ext === "";
  }

  triggerChange(filePath: string): void {
    for (const cb of this.onChangeCallbacks) {
      try { cb(filePath); } catch (err) { logger.error("Change callback error:", err); }
    }
  }

  onChange(cb: (filePath: string) => void): () => void {
    this.onChangeCallbacks.push(cb);
    return () => {
      const i = this.onChangeCallbacks.indexOf(cb);
      if (i > -1) this.onChangeCallbacks.splice(i, 1);
    };
  }

  setRebuilding(state: boolean): void {
    this.isRebuilding = state;
    if (state) this.lastRebuildTime = Date.now();
  }

  clear(): void {
    for (const [, w] of this.watchers) {
      try { w.close(); } catch {}
    }
    this.watchers.clear();
    this.onChangeCallbacks = [];
    this.isRebuilding = false;
  }
}