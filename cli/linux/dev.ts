import { spawn } from "child_process";

export default function openLinuxApp(executablePath: string): void {
    console.log(`Launching Linux development app: ${executablePath}`);

    const app = spawn(executablePath, [], {
        stdio: "inherit"
    });

    app.once("error", error => {
        console.error(
            `Failed to launch Linux development app: ${error.message}`
        );
        process.exit(1);
    });

    app.once("close", (code, signal) => {
        if (signal) {
            console.log(`Linux development app closed by ${signal}.`);
        } else {
            console.log(`Linux development app exited with code ${code}.`);
        }
        process.exit(code ?? (signal === "SIGINT" ? 0 : 1));
    });
}
