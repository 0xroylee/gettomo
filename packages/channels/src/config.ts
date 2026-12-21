import { Effect } from "effect";
import {
  FriendRegistry,
  FriendsError,
  isGroupTarget,
  nameProblem,
  type AgentRuntime,
  type Ledger,
  type HostEnv,
} from "@uragentfriends/core";
import { openSlack, validTime } from "./state.ts";
import type { Tokens, Transport } from "./socket.ts";

export type Execute = <A>(
  program: Effect.Effect<A, FriendsError, AgentRuntime | Ledger | HostEnv | FriendRegistry>,
) => Promise<A>;
export const socket = async (tokens: Tokens): Promise<Transport> =>
  (await import("./socket.ts")).createSocket(tokens);

interface Options {
  args: readonly string[];
  owner: string | undefined;
  dm: string | undefined;
  share: boolean;
  env: Readonly<Record<string, string | undefined>>;
}
const invalid = (message: string): never => {
  throw new FriendsError({ code: "usage", message });
};
const remote = async <T>(work: () => Promise<T>) => {
  try {
    return await work();
  } catch {
    throw new FriendsError({
      code: "unavailable",
      message: "Slack request failed. Check tokens, permissions and connectivity.",
    });
  }
};
async function checkTarget(execute: Execute, target: string) {
  if (isGroupTarget(target)) {
    const problem = nameProblem("group", target.slice(1));
    if (problem) invalid(problem);
    await execute(FriendRegistry.use((reg) => reg.readGroup(target.slice(1))));
  } else {
    const problem = nameProblem("friend", target);
    if (problem) invalid(problem);
    await execute(FriendRegistry.use((reg) => reg.readFriend(target)));
  }
}
async function configure(options: Options, execute: Execute) {
  const { owner, dm, share, env, args } = options;
  const [action, channel, target] = args;
  if (
    !action ||
    ![
      "connect",
      "disconnect",
      "status",
      "bind",
      "unbind",
      "notify",
      "approvals",
      "suggestions",
      "briefing",
    ].includes(action) ||
    args.length !==
      (action === "bind"
        ? 3
        : ["notify", "unbind", "approvals", "suggestions", "briefing"].includes(action)
          ? 2
          : 1) ||
    (action !== "connect" && (owner !== undefined || dm !== undefined)) ||
    (action !== "bind" && share)
  )
    return invalid("See friends slack --help.");
  const home = await execute(FriendRegistry.use((reg) => Effect.succeed(reg.home)));
  const store = openSlack(home);
  const { db, current, status } = store;
  try {
    const p = current();
    if (action === "status") return status();
    if (action === "disconnect") {
      store.forget();
      return status();
    }
    if (action === "connect") {
      if (p) return invalid("Disconnect Slack before changing the pairing.");
      if (!owner || !/^U[A-Z0-9]+$/.test(owner))
        return invalid("Use --owner with your Slack member ID (U...).");
      const botToken = env["SLACK_BOT_TOKEN"],
        appToken = env["SLACK_APP_TOKEN"];
      if (!botToken?.startsWith("xoxb-") || !appToken?.startsWith("xapp-"))
        return invalid("Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN in the environment.");
      if (dm !== undefined) await checkTarget(execute, dm);
      const { team, bot } = await remote(async () => {
        const client = await socket({ botToken, appToken });
        const identity = await client.identity();
        await client.verifyApp(appToken);
        return identity;
      });
      if (bot === owner) return invalid("Choose a human owner.");
      db.run(
        "INSERT INTO pairing(singleton,id,team,bot,owner,botToken,appToken,dm) VALUES(1,?,?,?,?,?,?,?)",
        [crypto.randomUUID(), team, bot, owner, botToken, appToken, dm ?? null],
      );
      return status();
    }
    if (!p || !channel) return invalid("Connect Slack first.");
    if (action === "briefing") {
      if (channel !== "off" && !validTime(channel))
        return invalid("Use friends slack briefing HH:MM or off.");
      db.run("UPDATE pairing SET briefing=? WHERE id=?", [
        channel === "off" ? null : channel,
        p.id,
      ]);
      return status();
    }
    if (action === "suggestions") {
      if (channel !== "on" && channel !== "off")
        return invalid("Use friends slack suggestions on|off.");
      db.run("UPDATE pairing SET suggestions=? WHERE id=?", [Number(channel === "on"), p.id]);
      return status();
    }
    if (action === "approvals") {
      if (channel !== "on" && channel !== "off")
        return invalid("Use friends slack approvals on|off.");
      db.transaction(() => {
        db.run("UPDATE pairing SET approvals=? WHERE id=?", [Number(channel === "on"), p.id]);
        if (channel === "off")
          db.run(
            "UPDATE cards SET state='revoked' WHERE pairing=? AND state IN ('issuing','pending','allow','deny','acting')",
            [p.id],
          );
      }).immediate();
      return status();
    }
    if (target) await checkTarget(execute, target);
    if (action === "notify" && channel === "off") {
      db.run("UPDATE pairing SET notify=NULL WHERE id=?", [p.id]);
      return status();
    }
    const id =
      action === "unbind" && /^[CG][A-Z0-9]+$/.test(channel)
        ? channel
        : await remote(async () => {
            const client = await socket(p);
            return client.channel(channel);
          });
    if (!id) return invalid("Invite the bot to a non-shared channel and use its '#name' or ID.");
    db.transaction(() => {
      if (current()?.id !== p.id) invalid("Slack pairing changed. Try again.");
      if (action === "notify")
        db.run("UPDATE pairing SET notify=?,since=?,cursor=0", [id, Date.now()]);
      else if (action === "unbind") db.run("DELETE FROM bindings WHERE channel=?", [id]);
      else if (target)
        db.run(
          `INSERT INTO bindings VALUES(?,?,?,?) ON CONFLICT(channel)
          DO UPDATE SET target=excluded.target,share=excluded.share,revision=excluded.revision
          WHERE target<>excluded.target OR share<>excluded.share`,
          [id, target, Number(share), crypto.randomUUID()],
        );
      else invalid("Choose a Friend or @group.");
    }).immediate();
    return status();
  } finally {
    store.close();
  }
}
export const configureSlack = (options: Options, execute: Execute) =>
  Effect.tryPromise({
    try: () => configure(options, execute),
    catch: (error) =>
      error instanceof FriendsError
        ? error
        : new FriendsError({
            code: "blocked",
            message: "Cannot use slack.db. Check its contents and owner-only permissions.",
          }),
  });
