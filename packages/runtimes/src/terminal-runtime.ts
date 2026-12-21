import { Effect } from "effect";

import { join } from "node:path";
import {
  type AgentRuntime,
  FriendsError,
  type LiveSession,
  type StartSession,
  type SendMessage,
  type TurnOutcome,
} from "@uragentfriends/core";
import {
  launch,
  provider,
  providers,
  problem,
  type Environment,
  type TerminalHost,
} from "./terminal-host.ts";
import {
  checked,
  checksum,
  invalidStore,
  openTerminalStore,
  handoffMs,
  type TerminalStore,
  type Turn,
} from "./terminal-store.ts";
import { fingerprint, profileScope } from "./terminal-worker.ts";

interface Options {
  kind: TerminalHost;
  home: string;
  entry: string;
  env: Environment;
}
type Runtime = (typeof AgentRuntime)["Service"];
const status = (row: Turn): LiveSession["status"] =>
  row.state === "completed" ? "idle" : row.state === "failed" ? "error" : "running";

export function makeTerminalRuntime({
  kind,
  home,
  entry,
  env,
}: Options): Runtime & { close: () => Promise<void> } {
  const path = join(home, kind + ".db");
  const profile =
    kind === "herdr"
      ? env["FRIENDS_HERDR_SESSION"]
      : kind === "orca"
        ? env["ORCA_USER_DATA_PATH"]
        : env["REX_SERVER"];
  const settings = Buffer.from(
    JSON.stringify({
      home: env["HOME"],
      codex: env["CODEX_HOME"],
      claude: env["CLAUDE_CONFIG_DIR"],
      profile: new Bun.CryptoHasher("sha256").update(profile ?? "").digest("hex"),
    }),
  ).toString("base64url");
  const scope = profileScope(settings);
  let store: TerminalStore | null = null;
  const use = <A>(f: (s: TerminalStore) => A | Promise<A>) =>
    Effect.tryPromise({
      try: async () => {
        const s = (store ??= openTerminalStore(path, kind, scope, true));
        s.verify();
        return f(s);
      },
      catch: (e) => (e instanceof FriendsError ? e : invalidStore()),
    });

  async function dispatch(s: TerminalStore, input: StartSession | SendMessage) {
    const { db, host } = s;
    const job = db
      .transaction(() => {
        const prior = s.latest(input.agentId);
        const first = "idempotencyKey" in input;
        const message = first ? input.idempotencyKey : input.messageId;
        if (prior?.message === message && prior.state !== "queued") return null;
        if (first && prior) throw problem("conflict", "Session already exists.");
        if (!first) {
          if (!prior) throw problem("rejected", "Unknown Friends terminal session.");
          if (input.lastMessageId !== prior.message)
            throw problem("conflict", "The recorded session advanced before dispatch.");
          if (prior.state !== "completed" || !prior.session)
            throw problem("conflict", "This terminal session is busy or has no verified result.");
          const check = input.expected;
          if (
            check &&
            (check.cwd !== prior.cwd ||
              check.model !== prior.model ||
              check.messageId !== prior.message)
          )
            throw problem("conflict", "The selected session changed.");
        }
        const now = Date.now();
        const turn: Turn = {
          agent: input.agentId,
          ticket: crypto.randomUUID(),
          message,
          host,
          model: first ? input.model : prior!.model,
          cwd: first ? input.cwd : prior!.cwd,
          title: first ? input.title : prior!.title,
          session: prior?.session ?? null,
          state: "queued",
          created: now,
          updated: now,
          prompt: input.prompt,
          result: null,
        };
        const bin = provider(turn.model, env);
        db.run(
          "INSERT INTO turns(ticket,message,agent,host,model,cwd,title,prompt,session,state,created,updated,integrity) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
          [
            turn.ticket,
            message,
            turn.agent,
            host,
            turn.model,
            turn.cwd,
            turn.title,
            turn.prompt,
            turn.session,
            "queued",
            now,
            now,
            checksum(turn),
          ],
        );
        return { turn, bin };
      })
      .immediate();
    if (!job) return;
    const { turn, bin } = job;
    const worker = [
      process.execPath,
      "--no-env-file",
      entry,
      "__terminal-worker",
      kind,
      path,
      settings,
      turn.ticket,
      bin,
      fingerprint(turn, bin),
    ];
    const result = await launch(
      kind,
      env,
      turn.cwd,
      worker,
      "friends-" + turn.ticket.slice(0, 8),
    ).catch((e: unknown) => (e instanceof FriendsError ? e : null));
    // A terminal receipt is not a worker acknowledgement. A transfer can
    // succeed even if its launching CLI exits nonzero.
    const deadline = Math.min(
      turn.created + handoffMs,
      Date.now() + (result && !(result instanceof FriendsError) && result.code === 0 ? 12000 : 750),
    );
    while (Date.now() < deadline) {
      if (s.ticket(turn.ticket)?.state !== "queued") break;
      await Bun.sleep(50);
    }
    s.verify();
    db.transaction(() => {
      const current = s.ticket(turn.ticket);
      if (!current) throw invalidStore();
      if (current.state !== "queued") return;
      // Revoke only an unclaimed handoff under the same lock as worker startup.
      // A delayed terminal cannot race a later explicit retry.
      db.run("DELETE FROM turns WHERE ticket=? AND state='queued'", [turn.ticket]);
    }).immediate();
    if (!s.ticket(turn.ticket)) {
      if (result instanceof FriendsError) throw result;
      throw problem(
        "unavailable",
        "No worker started. Check " + kind + " and its local workspace, then retry.",
      );
    }
  }
  return {
    name: kind,
    close: async () => {
      store?.db.close();
      store = null;
    },
    host: () => use((s) => s.host),
    providers: () => use(() => providers(env)),
    discover: () =>
      use((s) =>
        s.db
          .query<Turn, [string]>(
            "SELECT * FROM turns WHERE seq IN (SELECT MAX(seq) FROM turns WHERE host=? GROUP BY agent)",
          )
          .all(s.host)
          .map((raw) => {
            const row = checked(raw)!;
            return {
              agentId: row.agent,
              model: row.model,
              cwd: row.cwd,
              title: row.title,
              status: status(row),
              updatedAt: new Date(row.updated).toISOString(),
              attention: row.state === "failed",
            };
          }),
      ),
    validateSession: (agent, messages) =>
      use((s) => {
        const history = s.db
          .query<Turn, [string, string]>(
            "SELECT * FROM turns WHERE agent=? AND host=? ORDER BY seq DESC",
          )
          .all(agent, s.host);
        const head = history[0];
        const expected = new Set(messages);
        if (!head || expected.size !== messages.length || history.length !== messages.length)
          throw invalidStore();
        for (const row of history) {
          checked(row);
          if (
            !expected.delete(row.message) ||
            row.session !== head.session ||
            row.model !== head.model ||
            row.cwd !== head.cwd
          )
            throw invalidStore();
        }
        return head.message;
      }),
    start: (input) => use((s) => dispatch(s, input)),
    send: (input) => use((s) => dispatch(s, input)),
    inspect: (agent) =>
      use((s) => {
        const row = s.latest(agent);
        return !row || row.state === "queued"
          ? null
          : { agentId: agent, model: row.model, status: status(row) };
      }),
    awaitTurn: (agent, timeout, message) =>
      use(async (s): Promise<TurnOutcome> => {
        const deadline = Date.now() + timeout;
        for (;;) {
          s.verify();
          const row = s.latest(agent);
          if (!row || (message !== null && row.message !== message))
            throw problem("uncertain", "Cannot verify this terminal turn. No reply was collected.");
          if (row.state === "completed") return { status: "completed", text: row.result! };
          if (row.state === "failed") return { status: "failed", error: row.result! };
          if (Date.now() >= deadline) return { status: "running" };
          await Bun.sleep(Math.min(150, deadline - Date.now()));
        }
      }),
  };
}
