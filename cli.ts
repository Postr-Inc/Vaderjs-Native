#!/usr/bin/env bun
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import readline from "readline";

const cwd = process.cwd();

/* ------------------------------------------------ utils ------------------------------------------------ */

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise(resolve =>
    rl.question(question + " ", ans => {
      rl.close();
      resolve(ans.trim());
    })
  );
}

async function run(cmd: string, args: string[] = []) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
  });

  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Command failed: ${cmd} ${args.join(" ")} (exit ${code})`);
  }
}

function logSection(title: string) {
  console.log(`\n${title}`);
  console.log("─".repeat(title.length));
}

/* ------------------------------------------------ frameworks ------------------------------------------------ */

const UI_FRAMEWORKS: Record<string, any> = {
  none: {
    name: "None (Basic)",
    runtimeDeps: [],
    devDeps: [],
  },

  daisyui: {
    name: "VaderUI (DaisyUI)",
    runtimeDeps: ["vaderjs-daisyui", "daisyui"],
    devDeps: ["tailwindcss", "postcss", "autoprefixer"],
    pluginImport: `import daisyui from "vaderjs-daisyui";`,
    pluginRef: "daisyui",
    requiresRootCss: true,
    requiresTailwindConfig: true,
  },
};

const STARTER_APPS = {
  todo: "Task Lab — Todo app (VaderUI + DaisyUI)",
  game: "Tap Rush — reaction game",
  showcase: "Native Studio — VaderJS Native showcase",
};

const GAME_STYLES = `
* { box-sizing: border-box; }
body { margin: 0; background: #080b16; color: #eef2ff; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
button { font: inherit; }
.starter-shell { min-height: 100vh; padding: 48px 24px; background: radial-gradient(ellipse at 50% 0%, #27215b 0, #101426 42%, #080b16 100%); }
.starter-wrap { max-width: 860px; margin: 0 auto; }
.starter-eyebrow { color: #9e9bff; font-size: 12px; font-weight: 800; letter-spacing: .18em; text-transform: uppercase; }
.starter-title { margin: 12px 0; font-size: clamp(42px, 8vw, 72px); letter-spacing: -.06em; line-height: 1; }
.starter-copy { color: #a6acc5; font-size: 17px; }
.game-card { margin-top: 32px; padding: 28px; border: 1px solid #ffffff1a; border-radius: 24px; background: #ffffff0a; box-shadow: 0 24px 80px #0005; }
.game-stats { display: flex; justify-content: space-between; gap: 16px; }
.game-stat-label { color: #9ba4c3; font-size: 12px; text-transform: uppercase; letter-spacing: .12em; }
.game-stat-value { margin-top: 6px; font-size: 36px; font-weight: 800; }
.game-stage { position: relative; height: 300px; margin-top: 24px; overflow: hidden; border: 1px solid #ffffff1a; border-radius: 18px; background: linear-gradient(135deg, #151a32, #111629); }
.game-target { position: absolute; width: 58px; height: 58px; transform: translate(-50%, -50%); border: 0; border-radius: 50%; background: linear-gradient(135deg, #a78bfa, #ec4899); box-shadow: 0 0 36px #a855f799; cursor: pointer; }
.starter-button { margin-top: 20px; padding: 12px 20px; border: 0; border-radius: 12px; color: white; background: #7657f6; font-weight: 750; cursor: pointer; }
.starter-button:disabled { opacity: .5; cursor: default; }
.game-hint { float: right; margin-top: 30px; color: #9ba4c3; font-size: 13px; }
@media (max-width: 560px) { .starter-shell { padding: 32px 16px; } .game-card { padding: 20px; } .game-stage { height: 240px; } }
`;

const SHOWCASE_STYLES = `
* { box-sizing: border-box; }
body { margin: 0; background: #f5f7fb; color: #172033; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
button { font: inherit; }
.starter-shell { min-height: 100vh; padding: 40px 24px; }
.starter-wrap { max-width: 1000px; margin: 0 auto; }
.starter-nav { display: flex; align-items: center; justify-content: space-between; }
.starter-brand { font-size: 18px; font-weight: 850; letter-spacing: -.04em; }
.starter-badge { padding: 7px 12px; border: 1px solid #dfe4f1; border-radius: 999px; color: #4a5570; background: white; font-size: 12px; font-weight: 700; }
.starter-hero { padding: 64px 0 36px; }
.starter-eyebrow { color: #6951db; font-size: 12px; font-weight: 800; letter-spacing: .16em; text-transform: uppercase; }
.starter-title { max-width: 680px; margin: 12px 0; font-size: clamp(38px, 7vw, 64px); letter-spacing: -.06em; line-height: 1.04; }
.starter-copy { max-width: 600px; color: #69738a; font-size: 17px; line-height: 1.65; }
.starter-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
.starter-card { padding: 22px; border: 1px solid #e4e8f1; border-radius: 18px; background: white; box-shadow: 0 8px 24px #18264a08; }
.starter-card-label { color: #79839a; font-size: 12px; font-weight: 750; letter-spacing: .1em; text-transform: uppercase; }
.starter-card-value { margin-top: 12px; font-size: 28px; font-weight: 850; letter-spacing: -.04em; }
.starter-card-copy { margin-top: 8px; color: #788197; font-size: 14px; line-height: 1.5; }
.starter-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 20px; }
.starter-button { padding: 12px 18px; border: 0; border-radius: 11px; color: white; background: #6951db; font-weight: 750; cursor: pointer; }
.starter-button-secondary { border: 1px solid #dfe4f1; color: #39445b; background: white; }
.starter-footer { margin-top: 36px; color: #8a93a7; font-size: 13px; }
@media (max-width: 700px) { .starter-shell { padding: 28px 18px; } .starter-hero { padding-top: 48px; } .starter-grid { grid-template-columns: 1fr; } }
`;

/* ------------------------------------------------ project generator ------------------------------------------------ */

export async function initProject(dir?: string) {
  console.log("🚀 Initializing Vader.js project");

  const projectDir = path.resolve(cwd, dir || ".");

  if (!fsSync.existsSync(projectDir)) {
    await fs.mkdir(projectDir, { recursive: true });
  }

  if (fsSync.readdirSync(projectDir).length) {
    const confirm = await ask("Directory is not empty. Continue? (y/n):");
    if (confirm !== "y") process.exit(0);
  }

  /* ---------------- language ---------------- */

  console.log("\nSelect language:");
  console.log("  1. JavaScript");
  console.log("  2. TypeScript");

  const useTypeScript = (await ask("Choose (1-2):")) === "2";

  const fileExt = useTypeScript ? "tsx" : "jsx";
  const configExt = useTypeScript ? "ts" : "js";

  /* ---------------- port ---------------- */

  const portInput = (await ask("Enter dev server port (default 5173):")) || "5173";
  const port = Number(portInput);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("Invalid port. Choose a number between 1 and 65535.");
    process.exit(1);
  }

  /* ---------------- starter app ---------------- */

  console.log("\nChoose a starter app:");
  Object.values(STARTER_APPS).forEach((name, i) => {
    console.log(`  ${i + 1}. ${name}`);
  });

  const starterKeys = Object.keys(STARTER_APPS) as Array<keyof typeof STARTER_APPS>;
  const starterKey = starterKeys[Number(await ask(`Choose (1-${starterKeys.length}):`)) - 1];

  if (!starterKey) {
    console.error("Invalid starter app choice.");
    process.exit(1);
  }

  /* ---------------- framework ---------------- */

  let frameworkKey: string;

  if (starterKey === "todo") {
    frameworkKey = "daisyui";
    console.log("Using VaderUI (DaisyUI) for the Todo starter.");
  } else {
    console.log("\nSelect UI framework:");

    const keys = Object.keys(UI_FRAMEWORKS);
    keys.forEach((key, index) => {
      console.log(`  ${index + 1}. ${UI_FRAMEWORKS[key].name}`);
    });

    frameworkKey = keys[Number(await ask(`Choose (1-${keys.length}):`)) - 1];

    if (!frameworkKey || !UI_FRAMEWORKS[frameworkKey]) {
      console.error("Invalid UI framework choice.");
      process.exit(1);
    }
  }

  const framework = UI_FRAMEWORKS[frameworkKey];

  /* ------------------------------------------------ folders ------------------------------------------------ */

  logSection("📁 Creating project structure");

  for (const directory of ["app", "src", "public"]) {
    await fs.mkdir(path.join(projectDir, directory), { recursive: true });
  }

  /* ------------------------------------------------ framework configs ------------------------------------------------ */

  if (framework.requiresRootCss) {
    await fs.writeFile(
      path.join(projectDir, "root.css"),
      `@import "tailwindcss";
@plugin "daisyui";
`
    );
  }

  if (framework.requiresTailwindConfig) {
    await fs.writeFile(
      path.join(projectDir, "tailwind.config.js"),
      `export default {
  content: [
    "./app/**/*.{js,jsx,ts,tsx}",
    "./src/**/*.{js,jsx,ts,tsx}"
  ],

  theme: { extend: {} },

  plugins: [require("daisyui")]
};
`
    );
  }

  /* ------------------------------------------------ app/index template ------------------------------------------------ */

  const appIndexTemplate = starterKey === "todo"
    ? `
import { useState } from "vaderjs-native";

function Main() {
  const [tasks, setTasks] = useState([
    { id: 1, title: "Ship the first version", done: false },
    { id: 2, title: "Make it feel ridiculously good", done: false },
    { id: 3, title: "Celebrate the small wins", done: true },
  ]);
  const [draft, setDraft] = useState("");
  const [filter, setFilter] = useState("all");
  const completeCount = tasks.filter(task => task.done).length;
  const visibleTasks = tasks.filter(task =>
    filter === "all" || (filter === "active" ? !task.done : task.done)
  );

  return (
    <main className="min-h-screen bg-base-200 px-4 py-10 text-base-content">
      <section className="mx-auto max-w-3xl">
        <header className="mb-8 flex items-center justify-between">
          <div>
            <p className="text-sm font-bold uppercase tracking-[0.2em] text-primary">Task Lab</p>
            <h1 className="mt-2 text-4xl font-black tracking-tight sm:text-5xl">Make room for <span className="text-primary">great work.</span></h1>
          </div>
          <span className="badge badge-primary badge-lg">VaderJS</span>
        </header>

        <div className="stats stats-vertical mb-6 w-full shadow sm:stats-horizontal">
          <div className="stat">
            <div className="stat-title">All tasks</div>
            <div className="stat-value text-primary">{tasks.length}</div>
            <div className="stat-desc">One step at a time</div>
          </div>
          <div className="stat">
            <div className="stat-title">Completed</div>
            <div className="stat-value text-secondary">{completeCount}</div>
            <div className="stat-desc">{tasks.length ? Math.round((completeCount / tasks.length) * 100) : 0}% of your list</div>
          </div>
          <div className="stat">
            <div className="stat-title">Still in play</div>
            <div className="stat-value">{tasks.length - completeCount}</div>
            <div className="stat-desc">You’ve got this</div>
          </div>
        </div>

        <div className="card border border-base-300 bg-base-100 shadow-xl">
          <div className="card-body">
            <form className="join w-full" onSubmit={event => {
              event.preventDefault();
              const title = draft.trim();
              if (!title) return;
              setTasks([...tasks, { id: Date.now(), title, done: false }]);
              setDraft("");
            }}>
              <input
                className="input input-bordered join-item w-full"
                placeholder="What are you making happen?"
                value={draft}
                onChange={event => setDraft(event.target.value)}
              />
              <button className="btn btn-primary join-item" type="submit">Add task</button>
            </form>

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <div className="join">
                {["all", "active", "done"].map(option => (
                  <button
                    className={\`btn btn-sm join-item \${filter === option ? "btn-neutral" : "btn-ghost"}\`}
                    onClick={() => setFilter(option)}
                  >
                    {option[0].toUpperCase() + option.slice(1)}
                  </button>
                ))}
              </div>
              <button
                className="btn btn-ghost btn-sm text-error"
                onClick={() => setTasks(tasks.filter(task => !task.done))}
              >
                Clear completed
              </button>
            </div>

            <ul className="mt-2 divide-y divide-base-300">
              {visibleTasks.length ? visibleTasks.map(task => (
                <li className="flex items-center gap-3 py-4">
                  <input
                    className="checkbox checkbox-primary"
                    type="checkbox"
                    checked={task.done}
                    onChange={() => setTasks(tasks.map(item =>
                      item.id === task.id ? { ...item, done: !item.done } : item
                    ))}
                  />
                  <span className={task.done ? "flex-1 text-base-content/50 line-through" : "flex-1"}>
                    {task.title}
                  </span>
                  <button
                    className="btn btn-ghost btn-xs"
                    aria-label="Delete task"
                    onClick={() => setTasks(tasks.filter(item => item.id !== task.id))}
                  >
                    Delete
                  </button>
                </li>
              )) : (
                <li className="py-10 text-center text-base-content/60">Nothing here yet. Add a task and get rolling.</li>
              )}
            </ul>
          </div>
        </div>
        <p className="mt-5 text-center text-sm text-base-content/60">Built with VaderJS Native + VaderUI (DaisyUI). Your next idea starts here.</p>
      </section>
    </main>
  );
}

export default Main;
`
    : starterKey === "game"
    ? `
import * as Vader from "vaderjs-native";
import { useState } from "vaderjs-native";

function Main() {
  const [score, setScore] = useState(0);
  const [timeLeft, setTimeLeft] = useState(20);
  const [playing, setPlaying] = useState(false);
  const [target, setTarget] = useState({ x: 50, y: 50 });

  Vader.useEffect(() => {
    if (!playing) return;
    if (timeLeft <= 0) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => setTimeLeft(timeLeft - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [playing, timeLeft]);

  const startGame = () => {
    setScore(0);
    setTimeLeft(20);
    setPlaying(true);
    setTarget({ x: 50, y: 50 });
  };

  return (
    <main className="starter-shell">
      <section className="starter-wrap">
        <p className="starter-eyebrow">A tiny native arcade</p>
        <h1 className="starter-title">Tap Rush<span style={{ color: "#a78bfa" }}>.</span></h1>
        <p className="starter-copy">How many targets can you hit in 20 seconds? Quick reflexes win.</p>
        <div className="game-card">
          <div className="game-stats">
            <div><div className="game-stat-label">Score</div><div className="game-stat-value">{score}</div></div>
            <div style={{ textAlign: "right" }}><div className="game-stat-label">Time left</div><div className="game-stat-value">{timeLeft}s</div></div>
          </div>
          <div className="game-stage">
            {playing && (
              <button
                className="game-target"
                aria-label="Hit target"
                style={{ left: target.x + "%", top: target.y + "%" }}
                onClick={() => {
                  setScore(score + 1);
                  setTarget({ x: 12 + Math.random() * 76, y: 14 + Math.random() * 72 });
                }}
              />
            )}
          </div>
          <button className="starter-button" onClick={startGame}>
            {playing ? "Restart round" : timeLeft === 0 ? "Play again" : "Start game"}
          </button>
          <span className="game-hint">{playing ? "Go, go, go!" : "Your best run starts now."}</span>
        </div>
      </section>
    </main>
  );
}

export default Main;
`
    : `
import * as Vader from "vaderjs-native";
import { useState } from "vaderjs-native";

function Main() {
  const [count, setCount] = useState(0);
  const runtime = Vader.platform();

  return (
    <main className="starter-shell">
      <div className="starter-wrap">
        <nav className="starter-nav">
          <span className="starter-brand">✦ Native Studio</span>
          <span className="starter-badge">Running on {runtime}</span>
        </nav>

        <section className="starter-hero">
          <p className="starter-eyebrow">Your app starts here</p>
          <h1 className="starter-title">One codebase.<br />A whole lot of possibility.</h1>
          <p className="starter-copy">
            Build a delightful interface with VaderJS, then take it native.
            This starter gives you a working app to shape into your own.
          </p>
          <div className="starter-actions">
            <button className="starter-button" onClick={() => setCount(count + 1)}>
              Try Vader state · {count}
            </button>
            <button className="starter-button starter-button-secondary" onClick={() => Vader.showToast("Hello from your native-ready app!")}>
              Try native toast
            </button>
          </div>
        </section>

        <section className="starter-grid">
          <article className="starter-card">
            <div className="starter-card-label">UI runtime</div>
            <div className="starter-card-value">VaderJS</div>
            <p className="starter-card-copy">A lightweight component and state model to build your interface.</p>
          </article>
          <article className="starter-card">
            <div className="starter-card-label">Current platform</div>
            <div className="starter-card-value">{runtime}</div>
            <p className="starter-card-copy">Detect the native host at runtime with Vader.platform().</p>
          </article>
          <article className="starter-card">
            <div className="starter-card-label">Next step</div>
            <div className="starter-card-value">Make it yours</div>
            <p className="starter-card-copy">Add screens in app/, wire routes, and explore native APIs.</p>
          </article>
        </section>
        <p className="starter-footer">Starter showcase · Replace this screen with your idea.</p>
      </div>
    </main>
  );
}

export default Main;
`;

  if (starterKey !== "todo") {
    await fs.writeFile(
      path.join(projectDir, "src/starter.css"),
      starterKey === "game" ? GAME_STYLES : SHOWCASE_STYLES
    );
  }

  await fs.writeFile(
    path.join(projectDir, `app/index.${fileExt}`),
    appIndexTemplate
  );

  /* ------------------------------------------------ Router scaffold ------------------------------------------------ */

  const routerCode = `
import * as Vader from "vaderjs-native";
import { createRouter } from "vaderjs-native/router";
import Main from "../app/index";

export const router = createRouter({
  routes: [
    {
      path: "/",
      component: Main,
    },
  ],

  fallback: function NotFound() {
    return <div style={{
      padding: "40px",
      textAlign: "center",
      fontFamily: "sans-serif"
    }}>
      404 - Page Not Found
    </div>;
  },
});
`;

  await fs.writeFile(path.join(projectDir, "src/router.tsx"), routerCode);

  /* ------------------------------------------------ App.tsx wrapper ------------------------------------------------ */

  // CSS is managed by VaderJS importCSS and injected into the generated HTML.
  // Keep application entrypoints free of CSS imports to avoid duplicate bundling.
  const appWrapper = `
import * as Vader from "vaderjs-native";
import { useRoute } from "vaderjs-native/router";
import { router } from "./src/router";

function App() {
  const route = useRoute();

  if (!route) {
    const Fallback = router.getFallback();
    return <Fallback />;
  }

  const Component = route.route.component;
  return <Component />;
}

Vader.render(Vader.createElement(App), document.getElementById("app"));
export default App;
`;

  await fs.writeFile(path.join(projectDir, "App.tsx"), appWrapper);

  /* ------------------------------------------------ jsconfig ------------------------------------------------ */

  await fs.writeFile(
    path.join(projectDir, "jsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          jsx: "react",
          jsxFactory: "Vader.createElement",
          jsxFragmentFactory: "Fragment",
        },
        include: ["app", "src"],
      },
      null,
      2
    )
  );

  /* ------------------------------------------------ config ------------------------------------------------ */

  const name = path.basename(projectDir);

  const pluginImport = framework.pluginImport
    ? framework.pluginImport + "\n"
    : "";

  const pluginsArray = framework.pluginRef
    ? `[${framework.pluginRef}]`
    : `[]`;

  // Register only browser-ready CSS files.
  // root.css is consumed by Tailwind and compiled to public/styles.css.
  const globalStyles: string[] = [];

  if (framework.requiresRootCss) {
    globalStyles.push("./public/styles.css");
  }

  if (starterKey !== "todo") {
    globalStyles.push("./src/starter.css");
  }

  const importCSSConfig = globalStyles.length
    ? `importCSS: {
    files: ${JSON.stringify(globalStyles, null, 2).replace(/\n/g, "\n    ")}
  },`
    : "";

  const config = `
${pluginImport}
import defineConfig from "vaderjs-native/config";

export default defineConfig({
  server: {
    port: ${port}
  },

  ${importCSSConfig}

  app: {
    name: ${JSON.stringify(name)},
    id: ${JSON.stringify(`com.example.${name}`)},
    version: { code: 1, name: "1.0.0" },
  },

  platforms: {
    web: {
      title: ${JSON.stringify(name)},
      themeColor: "#111827"
    }
  },

  plugins: ${pluginsArray}
});
`;

  await fs.writeFile(
    path.join(projectDir, `vaderjs.config.${configExt}`),
    config
  );

  /* ------------------------------------------------ package.json ------------------------------------------------ */

  const pkg: {
    name: string;
    version: string;
    type: string;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  } = {
    name,
    version: "1.0.0",
    type: "module",
    dependencies: {
      "vaderjs-native": "latest",
    },
    devDependencies: {},
  };

  framework.runtimeDeps?.forEach((dependency: string) => {
    pkg.dependencies[dependency] = "latest";
  });

  framework.devDeps?.forEach((dependency: string) => {
    pkg.devDependencies[dependency] = "latest";
  });

  await fs.writeFile(
    path.join(projectDir, "package.json"),
    JSON.stringify(pkg, null, 2)
  );

  logSection("📦 Installing dependencies");

  await run("bun", ["install"]);

  console.log(`\n✅ Project ready → http://localhost:${port}`);
}

/* ------------------------------------------------ cli entry ------------------------------------------------ */

if (import.meta.main) {
  const target = process.argv[2];
  initProject(target).catch(error => {
    console.error("\n❌ Project initialization failed:");
    console.error(error);
    process.exitCode = 1;
  });
}
