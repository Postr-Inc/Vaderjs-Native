import * as readline from "readline";
import { spawn } from "child_process";

export function openUrl(url: string): void {
  if (!url) return;
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {
    console.log(`  Open manually: ${url}`);
  }
}

export async function confirm(question: string, defaultYes = false): Promise<boolean> {
  if (!process.stdin.isTTY) return defaultYes;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<boolean>((resolve) => {
      const suffix = defaultYes ? " [Y/n] " : " [y/N] ";
      rl.question(question + suffix, (answer) => {
        const a = answer.trim().toLowerCase();
        if (!a) return resolve(defaultYes);
        resolve(a === "y" || a === "yes");
      });
    });
  } finally {
    rl.close();
  }
}

export async function confirmWithLink(
  question: string,
  url: string,
  defaultYes = false
): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.log(`  ${question} ${defaultYes ? "[Y/n]" : "[y/N]"}`);
    if (url) console.log(`  Release notes: ${url}`);
    return defaultYes;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const suffix = defaultYes ? " [Y/n/o] " : " [y/N/o] ";
      const answer = await new Promise<string>((resolve) =>
        rl.question(question + suffix, resolve)
      );
      const a = answer.trim().toLowerCase();
      if (a === "o" || a === "open" || a === "l" || a === "link") {
        openUrl(url);
        continue;
      }
      if (!a) return defaultYes;
      return a === "y" || a === "yes";
    }
  } finally {
    rl.close();
  }
}

export function formatAge(iso?: string): string {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.floor(ms / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}