#!/usr/bin/env bun
import { runTerminalWorker } from "@uragentfriends/runtimes";
import { spawn } from "node:child_process";
import { run } from "./cli.ts";

/** Runs the editor through the shell so values such as "code --wait" work. */
const openEditor = (editor: string, path: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const child = spawn(`${editor} "$FRIENDS_EDIT_PATH"`, {
      shell: true,
      stdio: "inherit",
      env: { ...process.env, FRIENDS_EDIT_PATH: path },
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });

if (process.argv[2] === "__terminal-worker") {
  process.exit(await runTerminalWorker(process.argv.slice(3)).catch(() => 1));
}

const result = await run(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  openEditor,
  entry: import.meta.path,
  publish: (snapshot) => process.stdout.write(snapshot),
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.exitCode;
