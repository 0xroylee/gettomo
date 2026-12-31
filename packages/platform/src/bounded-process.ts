import { spawn } from "node:child_process";

/** Drain both pipes against one byte budget and reap the child before releasing a slot. */
export function boundedProcess(
  file: string,
  args: readonly string[],
  options: {
    env: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    signal: AbortSignal;
  },
): Promise<{ stdout: string; stderr: string; code: number | null; error: string | null }> {
  return new Promise((resolve) => {
    const group = process.platform !== "win32";
    const startedAt = performance.now();
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env,
      detached: group,
    });
    let error: string | null = null;
    let bytes = 0;
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    const kill = (reason: string) => {
      if (error) return;
      error = reason;
      if (group && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const abort = () => kill("Check cancelled");
    const timer = setTimeout(() => kill("Check timed out"), options.timeoutMs);
    options.signal.addEventListener("abort", abort, { once: true });
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > options.maxBytes) kill("Check output exceeded limit");
      else chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", () => {
      error ??= "Cannot start check";
    });
    child.on("close", (code) => {
      // The close callback can run before an overdue timer after a delayed loop tick.
      if (performance.now() - startedAt >= options.timeoutMs) error = "Check timed out";
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      // Preserve a leading BOM for the result parser to validate like any other character.
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      try {
        resolve({
          stdout: decoder.decode(Buffer.concat(stdout)),
          stderr: decoder.decode(Buffer.concat(stderr)),
          code,
          error,
        });
      } catch {
        resolve({ stdout: "", stderr: "", code, error: error ?? "Invalid UTF-8 check output" });
      }
    });
    if (options.signal.aborted) abort();
  });
}
