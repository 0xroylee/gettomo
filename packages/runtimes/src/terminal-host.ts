import { existsSync, readlinkSync } from "node:fs";
import { isAbsolute } from "node:path";
import { FriendsError, isValidHerdrSession, type ProviderInfo } from "@gettomo/core";
import { findExecutable, gettomoEnv, type Environment } from "@gettomo/platform";

export type { Environment } from "@gettomo/platform";

export const terminalHosts = ["orca", "herdr", "rex"] as const;
export type TerminalHost = (typeof terminalHosts)[number];
export const isTerminalHost = (kind: string): kind is TerminalHost =>
  terminalHosts.some((name) => name === kind);
export const herdrSession = (env: Environment) => gettomoEnv(env, "HERDR_SESSION");
export const problem = (code: FriendsError["code"], message: string) =>
  new FriendsError({ code, message });
const bundles = {
  orca: "/Applications/Orca.app/Contents/Resources/bin/orca",
  rex: "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex",
};
function executable(name: TerminalHost | "codex" | "claude", env: Environment) {
  const override = gettomoEnv(env, name.toUpperCase() + "_BIN");
  if (override) return isAbsolute(override) && existsSync(override) ? override : null;
  const path = findExecutable(env, name);
  if (name === "orca" || name === "rex") {
    // The macOS launcher can be missing or unable to resolve its own symlink.
    if (!path && existsSync(bundles[name])) return bundles[name];
    if (name === "orca" && path === "/usr/local/bin/orca" && existsSync(bundles.orca)) {
      try {
        readlinkSync(path);
      } catch {
        return bundles.orca;
      }
    }
  }
  return path;
}

// Check the same override, PATH and app bundle as the launcher without starting providers.
export const hasTerminalHostBinary = (kind: TerminalHost, env: Environment) =>
  executable(kind, env) !== null;

const validModel = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
export function provider(model: string, env: Environment) {
  const [kind, id, ...extra] = model.split("/");
  if ((kind !== "codex" && kind !== "claude") || !id || !validModel.test(id) || extra.length)
    throw problem("rejected", "Use a codex or claude model for terminal hosts.");
  const bin = executable(kind, env);
  if (!bin) throw problem("unavailable", "Install the " + kind + " CLI on this host.");
  return bin;
}
export async function providers(env: Environment): Promise<ProviderInfo[]> {
  const result: ProviderInfo[] = [];
  for (const id of ["codex", "claude"] as const) {
    const bin = executable(id, env);
    const configured = gettomoEnv(env, id.toUpperCase() + "_MODELS");
    let models =
      configured?.split(",").map((m) => m.trim()) ??
      (id === "claude" ? ["sonnet", "opus", "haiku"] : []);
    if (bin && id === "codex" && !configured) {
      try {
        const { stdout } = await command([bin, "debug", "models"]);
        const data = JSON.parse(stdout);
        models = data.models
          .filter((m: { visibility: string }) => m.visibility !== "hide")
          .map((m: { slug: string }) => m.slug);
      } catch {
        models = [];
      }
    }
    const available = [...new Set(models)].filter(
      (m) => typeof m === "string" && validModel.test(m),
    );
    result.push({
      id,
      label: id === "claude" ? "Claude Code" : "Codex",
      enabled: !!bin,
      status: bin && available.length ? "ready" : "unavailable",
      models: available.map((model, i) => ({
        id: model,
        label: model,
        isDefault: i === 0,
        aliases: [],
      })),
    });
  }
  return result;
}

async function command(argv: string[]) {
  const child = Bun.spawn(argv, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 10000,
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, code };
}

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export async function launch(
  host: TerminalHost,
  env: Environment,
  cwd: string,
  worker: string[],
  label: string,
) {
  const bin = executable(host, env);
  if (!bin) throw problem("unavailable", "Cannot find the " + host + " CLI.");
  if (
    worker.some((value) =>
      [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127),
    )
  )
    throw problem("rejected", "Terminal paths must not contain control characters.");
  const line = worker.map(quote).join(" ");
  if (host === "rex")
    return command([bin, "new", label, "--cwd", cwd, "--json", "--shell=none", "--", ...worker]);
  if (host === "orca")
    return command([
      bin,
      "terminal",
      "create",
      "--environment",
      "local",
      "--worktree",
      "path:" + cwd,
      "--title",
      label,
      "--command",
      line,
      "--json",
    ]);
  const session = herdrSession(env);
  if (!session || !isValidHerdrSession(session))
    throw problem(
      "unavailable",
      "Set GETTOMO_HERDR_SESSION to a running named local Herdr session.",
    );
  const prefix = [bin, "--session", session];
  const created = await command([
    ...prefix,
    "workspace",
    "create",
    "--cwd",
    cwd,
    "--label",
    label,
    "--no-focus",
  ]);
  if (created.code !== 0) return created;
  const pane = JSON.parse(created.stdout)?.result?.root_pane?.pane_id;
  if (typeof pane !== "string" || !/^w\d+:p\d+$/.test(pane))
    throw problem("unavailable", "Herdr did not identify the new pane.");
  return command([...prefix, "pane", "run", pane, line]);
}

export interface TerminalHostProbe {
  readonly kind: TerminalHost;
  readonly binary: string | null;
  readonly herdrSession: string | null;
  readonly herdrSessionValid: boolean;
  readonly providers: ReadonlyArray<ProviderInfo>;
}

export async function probeTerminalHost(
  kind: TerminalHost,
  env: Environment,
): Promise<TerminalHostProbe> {
  const session = kind === "herdr" ? (herdrSession(env) ?? null) : null;
  return {
    kind,
    binary: executable(kind, env),
    herdrSession: session,
    herdrSessionValid: session !== null && isValidHerdrSession(session),
    providers: await providers(env),
  };
}
