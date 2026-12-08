import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { loadConfig } from "../../main"; 

const PROJECT_ROOT = process.cwd();
const BUILD_DIR = path.join(PROJECT_ROOT, "build", "windows-src", "windows");

export default async function openWinApp(isDebug = true) {
  const config = await loadConfig();
  
  if (!fs.existsSync(BUILD_DIR)) {
    throw new Error(`Build directory does not exist: ${BUILD_DIR}. Run the build first.`);
  }

  console.log(`🔍 Searching for .exe in: ${BUILD_DIR}`);
  
  let exePath: string | null = null;

  // 🟢 Safe recursive search — no Glob, no crashes on missing folders
  const searchDir = (dir: string) => {
    if (exePath) return; // Stop immediately if we found it
    if (!fs.existsSync(dir)) return;

    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      
      // Look for any .exe that matches the app name
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".exe")) {
            // Prefer the one matching the app name, but take any if needed
            if (entry.name.includes(config.app.name) || !exePath) {
                exePath = path.join(dir, entry.name);
                if (entry.name.includes(config.app.name)) return; // Best match found
            }
        }
      }

      // Recurse into directories
      for (const entry of entries) {
        if (entry.isDirectory()) {
          searchDir(path.join(dir, entry.name));
        }
      }
    } catch (e) {
      // Ignore permission errors
    }
  };

  searchDir(BUILD_DIR);

  if (!exePath) {
    throw new Error(`No executable found under ${BUILD_DIR}`);
  }

  const finalExePath = exePath as string;
  const exeDir = path.dirname(finalExePath);
  const logPath = path.join(exeDir, "app.log");

  // 🟢 Log watcher setup (safe)
  try {
    if (fs.existsSync(logPath)) {
      fs.writeFileSync(logPath, "");
    }
  } catch (e) {
    // Ignore if file is locked
  }

  console.log(`🚀 Launching ${path.basename(finalExePath)} from ${exeDir}`);
  const proc = spawn(finalExePath, [], { stdio: "inherit", detached: false });

  let lastSize = 0;
  const watchLogs = setInterval(() => {
    try {
      if (!fs.existsSync(logPath)) return;
      const stats = fs.statSync(logPath);
      if (stats.size > lastSize) {
        const stream = fs.createReadStream(logPath, { start: lastSize, end: stats.size });
        stream.on("data", (chunk) => {
          process.stdout.write(`\x1b[32m[APP-LOG]\x1b[0m ${chunk.toString()}`);
        });
        lastSize = stats.size;
      }
    } catch (e) {
      // Ignore read errors
    }
  }, 100);

  proc.on("exit", (code) => {
    clearInterval(watchLogs);
    console.log(`\n=== App exited (${code}) ===`);
    process.exit(code || 0);
  });
}