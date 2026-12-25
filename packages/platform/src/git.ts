import type { Environment } from "./environment.ts";

// An inherited location can point Git or a provider at the wrong checkout.
const gitLocations = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
]);

export const withoutGitLocation = (env: Environment): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !gitLocations.has(entry[0]),
    ),
  );

/** Run Git directly with the caller's checkout and environment. Return stdout on success. */
export function runGit(bin: string, env: Environment, cwd: string, args: readonly string[]) {
  try {
    const result = Bun.spawnSync([bin, ...args], {
      cwd,
      env: withoutGitLocation(env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    return result.exitCode === 0 ? result.stdout.toString() : null;
  } catch {
    return null;
  }
}

/** Git ends a line with one newline. Other whitespace can be part of a path. */
export const gitLine = (output: string | null): string | null =>
  output?.endsWith("\n") ? output.slice(0, -1) : output;
