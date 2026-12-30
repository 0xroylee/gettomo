import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { board, BoardError } from "@vercel/board";
import { configFor, validateConfig, digest, type Input, type Runtime } from "./delivery.ts";

export class SetupError extends Error {}

const ownerSource = "task.task.owner from the vb tasks create --json response";

type Request = Pick<Input, "cli" | "home"> & {
  available: Record<Runtime, boolean>;
  revision?: string;
  answers?: string[];
};

function output(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 5000 });
  if (result.exitCode !== 0)
    throw new SetupError(
      "Run setup from a Git checkout with a GitHub origin and a local GetTomo roster.",
    );
  return result.stdout.toString().trim();
}

export async function setup(input: Request) {
  try {
    const dir = join(input.home, "plugins", "vercel-factory", "data");
    const file = join(dir, "config.json");
    const existing = () =>
      lstatSync(file, { throwIfNoEntry: false }) ? configFor(dir) : undefined;
    const previous = existing();
    const checkout = realpathSync(output("git", "rev-parse", "--show-toplevel"));
    const repo =
      /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
        output("git", "remote", "get-url", "origin"),
      )?.[1];
    const base = output("git", "branch", "--show-current");
    if (
      !repo ||
      !base ||
      checkout !== realpathSync(process.cwd()) ||
      (previous && (previous.repo !== repo || previous.base !== base))
    )
      throw new SetupError(
        "Use the trusted checkout root on its base branch with a matching GitHub origin.",
      );
    const entries: { friend?: { name: string } }[] = JSON.parse(
      output(process.execPath, input.cli, "list", "--json"),
    );
    const names = entries.flatMap((entry) => (entry.friend ? [entry.friend.name] : []));
    const url = process.env["BOARD_URL"];
    if (process.env["BOARD_PROFILE"]) throw new SetupError("Unset BOARD_PROFILE before setup.");
    const revision = digest([previous, checkout, repo, base, url]);
    const hosted = !url;
    if (!input.answers) {
      const lines = [
        "Paseo: " +
          (input.available.paseo ? "reachable" : "start a local daemon and check its URL."),
        "Orca: " +
          (input.available.orca ? "installed" : "install the local CLI") +
          " — register this checkout in Orca before running.",
        "Checkout: " + checkout,
        "GitHub: " + repo + " · base " + base,
        "Teammates: " + (names.join(", ") || "none") + " · Run gettomo setup for a starter team.",
        hosted ? "Hosted Board" : "Board: " + new URL(url).origin,
      ];
      return {
        revision,
        lines,
        fields: [
          ...(hosted
            ? [
                { label: "Board team", defaultValue: previous?.team },
                { label: "Board name (optional)", defaultValue: previous?.board },
              ]
            : []),
          { label: `Board owner ID (${ownerSource})`, defaultValue: previous?.owner },
          {
            label: "Dedicated Board channel outside automatic Eve watchers",
            defaultValue: previous?.channel,
          },
          { label: "Builder", defaultValue: previous?.builder },
          { label: "Independent reviewer", defaultValue: previous?.reviewer },
          {
            label: previous
              ? "Trusted check command (blank keeps all saved checks)"
              : "Trusted check command (no credentials)",
          },
        ],
        confirm:
          "Confirm Board identity and dedicated non-Eve channel, checkout, base, teammates and checks. Save privately?",
      };
    }
    if (revision !== input.revision)
      throw new SetupError("Settings or checkout changed. Restart setup.");
    const answers = input.answers;
    const team = hosted ? answers.shift() : undefined;
    const name = hosted ? answers.shift() : undefined;
    const [owner, channel, builder, reviewer, check] = answers;
    if (
      !builder ||
      !reviewer ||
      builder === reviewer ||
      !names.includes(builder) ||
      !names.includes(reviewer)
    )
      throw new SetupError(
        "Choose two distinct available teammates. Run gettomo setup to create a starter team.",
      );
    // @vercel/board 0.89 does not export its ChannelPath schema.
    if (
      !channel ||
      channel.length > 2048 ||
      !/^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(channel)
    )
      throw new SetupError("Use a dedicated lowercase Board channel such as www/production.");
    if (!owner || (hosted && !team) || (!check && !previous))
      throw new SetupError("Provide the Board identity, dedicated channel and an explicit check.");
    const config = validateConfig({
      ...previous,
      ...(url ? { url } : { team: team!, ...(name ? { board: name } : {}) }),
      owner,
      channel,
      checkout,
      repo,
      base,
      builder,
      reviewer,
      checks: check ? [check] : previous!.checks,
    });
    let identity;
    try {
      identity = await board(team ? { team, ...(name ? { name } : {}) } : {}).me();
    } catch (error) {
      if (
        url &&
        /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(new URL(url).hostname) &&
        error instanceof BoardError &&
        error.code === "unreachable"
      )
        throw new SetupError(
          "Could not reach the local Board. Start it with vb serve, verify BOARD_URL and retry setup.",
        );
      throw new SetupError(
        hosted
          ? "Could not verify Board identity. Check Board access, team and Board name, then retry setup."
          : "Could not verify Board identity. Check Board access and BOARD_URL, then retry setup.",
      );
    }
    if (identity.actor !== owner)
      throw new SetupError(
        `Board identity differs from the entered owner. Check your Board account and copy ${ownerSource}.`,
      );
    // Existing task keys include the exact configuration, including field order.
    if (digest([previous]) !== digest([existing()]))
      throw new SetupError("Settings changed. Restart setup.");
    if (
      digest(previous ?? null) !== digest(config) &&
      readdirSync(dir).some((entry) => /^\d+\.json$/.test(entry))
    )
      throw new SetupError(
        "Saved tasks depend on these settings. Use a separate GetTomo home for different settings.",
      );
    const temp = join(dir, randomUUID() + ".tmp");
    try {
      writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
    return {
      status: "saved",
      message: "Saved private Factory settings. Assign a task to gettomo before running.",
    };
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError("Check Board access, BOARD_URL and the private config.json (chmod 600).");
  }
}
