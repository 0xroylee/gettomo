import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { runtime } from "@gettomo/sdk";
import { LogLevel, SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { CaseBook, command, numberOf } from "./lab.ts";
import { connect, openDm } from "./slack.ts";
import type { Connection } from "./team.ts";

const home = resolve(
  process.env["DOGFOOD_HOME"] || join(homedir(), ".local/state/gettomo-slack-dogfood"),
);
const settings = [
  "SLACK_TEAM_ID",
  "SLACK_APP_ID",
  "SLACK_OWNER_ID",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "DOGFOOD_PROJECT",
  "DOGFOOD_HOST_ID",
  "DOGFOOD_MODEL",
] as const;
function required(key: (typeof settings)[number]) {
  return process.env[key]!.trim();
}
function checkCase(id: string | undefined): string {
  if (!id || !numberOf(id)) throw new Error("Expected a case ID such as DOG-001");
  return id;
}
async function main() {
  const [, , mode, arg] = process.argv;
  if (mode === command.report || mode === command.show || mode === command.resume) {
    const book = CaseBook.open(home, mode === command.resume);
    try {
      const result =
        mode === command.report
          ? book.report(arg)
          : mode === command.show
            ? book.inspect(checkCase(arg))
            : book.resume(checkCase(arg));
      console.log(JSON.stringify(result, null, 2));
      if (!result) process.exitCode = 1;
    } finally {
      book.close();
    }
    return;
  }
  if (mode !== command.listen && mode !== command.reconcile)
    throw new Error("Use listen, report, show, resume or reconcile.");
  if (process.env["DOGFOOD_LIVE"] !== "1") {
    console.error("Slack disabled. Explicit DOGFOOD_LIVE=1 required.");
    process.exitCode = 1;
    return;
  }
  const missing = settings.filter(
    (key) =>
      !(mode === command.reconcile && key === "SLACK_APP_TOKEN") && !process.env[key]?.trim(),
  );
  if (missing.length) {
    console.error("Missing settings", missing.join(", "));
    process.exitCode = 1;
    return;
  }
  const binding = {
    workspace: required("SLACK_TEAM_ID"),
    app: required("SLACK_APP_ID"),
    user: required("SLACK_OWNER_ID"),
  };
  if (!/^[UW][A-Z0-9]+$/u.test(binding.user)) throw new Error("Expected one Slack user.");
  const { HOME, PATH, USER, TMPDIR } = process.env;
  const config: Connection = {
    cwd: realpathSync(required("DOGFOOD_PROJECT")),
    home,
    runtime: runtime.paseo,
    hostId: required("DOGFOOD_HOST_ID"),
    model: required("DOGFOOD_MODEL"),
    env: { HOME, PATH, USER, TMPDIR },
  };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const info = statSync(home);
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.())
    throw new Error("Use a private home.");
  const web = new WebClient(required("SLACK_BOT_TOKEN"), {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: 10000,
    logLevel: LogLevel.ERROR,
  });
  if (mode === command.reconcile) {
    const id = checkCase(arg);
    const dm = await openDm(config, binding, web);
    try {
      if (await dm.reconcile(id)) console.info(id, "confirmed");
      else {
        console.error(id, "unconfirmed or ineligible");
        process.exitCode = 1;
      }
    } finally {
      dm.lab.close();
    }
    return;
  }
  const socket = new SocketModeClient({
    appToken: required("SLACK_APP_TOKEN"),
    logLevel: LogLevel.ERROR,
  });
  socket.on("error", () => console.error("Slack connection error."));
  const listener = await connect(config, binding, web, socket);
  const shutdown = new AbortController();
  const finish = () => {
    shutdown.abort();
  };
  process.once("SIGINT", finish);
  process.once("SIGTERM", finish);
  console.info("Listening for owner investigations.");
  try {
    while (!shutdown.signal.aborted) {
      try {
        await listener.lab.tick();
      } catch {
        console.error("Case processing interrupted. Check the local report.");
      }
      if (!shutdown.signal.aborted) await Bun.sleep(2000);
    }
  } finally {
    await listener.close();
  }
}
main().catch(() => {
  console.error(
    "Pilot command failed. Check arguments, private home, binding and connection settings.",
  );
  process.exitCode = 1;
});
