import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Runs the API and the worker in one container, for hosts that offer a single free service. Each gets only its own settings. */
const { RELAYER_PRIVATE_KEY, ...shared } = process.env;
const run = (file: string, env: NodeJS.ProcessEnv) => spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL(file, import.meta.url))], { env, stdio: "inherit" });
const parts: ChildProcess[] = [run("server.ts", shared), run("worker-main.ts", { ...shared, RELAYER_PRIVATE_KEY })];

let stopping = false;
const stop = (signal: NodeJS.Signals) => { stopping = true; for (const p of parts) p.kill(signal); };
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop(signal));
// One without the other would look healthy while payments wait, so end both and let the host start again.
for (const p of parts) p.on("exit", (code) => { if (!stopping) { process.exitCode = code || 1; stop("SIGTERM"); } });
