#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { runTerminalWorker } from "@gettomo/runtimes";
import { run } from "./cli.ts";

/** Runs the editor through the shell so values such as "code --wait" work. */
const openEditor = (editor: string, path: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(`${editor} "$GETTOMO_EDIT_PATH"`, {
      shell: true,
      stdio: "inherit",
      env: { ...process.env, GETTOMO_EDIT_PATH: path },
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });

const openUrl = async (url: string): Promise<boolean> => {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
  if (!command) return false;
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [url], { stdio: "ignore" });
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
};

const copyText = async (text: string): Promise<boolean> => {
  const candidates: ReadonlyArray<readonly [string, readonly string[]]> =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "linux"
        ? [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]],
          ]
        : [];
  const match = candidates.find(([bin]) => Boolean(Bun.which(bin)));
  if (!match) return false;
  const [command, args] = match;
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [...args], { stdio: ["pipe", "ignore", "ignore"] });
      child.once("error", () => resolve(false));
      child.stdin.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
      child.stdin.end(text);
    } catch {
      resolve(false);
    }
  });
};

if (process.argv[2] === "__terminal-worker") {
  process.exit(await runTerminalWorker(process.argv.slice(3)).catch(() => 1));
}

const result = await run(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  openEditor,
  openUrl,
  copyText,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  stdoutTTY: Boolean(process.stdout.isTTY),
  stderrTTY: Boolean(process.stderr.isTTY),
  write: (text) => process.stdout.write(text),
  writeError: (text) => process.stderr.write(text),
  entry: import.meta.path,
  publish: (snapshot) => process.stdout.write(snapshot),
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
