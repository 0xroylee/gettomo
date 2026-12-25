import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  type AgentRuntime,
  FriendsError,
  type ProviderInfo,
  type LiveSession,
  type TurnOutcome,
  type TurnRef,
} from "@gettomo/core";
import { Effect } from "effect";
import { type ToolRequest, toolPermission } from "./tool-permission.ts";

type RuntimeShape = (typeof AgentRuntime)["Service"];

type DeliveryFault = "unavailable" | "rejected" | "busy" | "uncertain-before" | "uncertain-after";

/**
 * A scenario file drives the scripted runtime. It is reread on every call, so a test can
 * change faults between commands. Session state lives in a SQLite file shared by processes.
 */
export interface Scenario {
  readonly host?: string;
  readonly providers?: ReadonlyArray<ProviderInfo>;
  /** The first reply whose `match` occurs in the prompt wins; otherwise the reply echoes it. */
  readonly replies?: ReadonlyArray<{ readonly match: string; readonly text: string }>;
  /** Existing sessions, as if started outside the CLI. */
  readonly sessions?: ReadonlyArray<{
    readonly id: string;
    readonly model?: string;
    readonly lastMessage?: string;
    readonly cwd?: string;
    readonly title?: string;
    readonly status?: LiveSession["status"];
    readonly permission?: boolean;
    readonly request?: ToolRequest;
    readonly updatedAt?: string;
    readonly attention?: boolean;
    readonly archived?: boolean;
    readonly background?: boolean;
  }>;
  readonly faults?: {
    readonly host?: "unavailable";
    readonly start?: DeliveryFault;
    readonly send?: DeliveryFault;
    readonly await?: "timeout" | "error" | "permission";
    readonly awaitSynthesis?: "error";
    /** Makes session lookups fail, as when the connection drops right after a send. */
    readonly inspect?: "unavailable";
  };
  /** Delay inside start and send, to widen race windows in concurrency tests. */
  readonly delayMs?: number;
  readonly awaitDelayMs?: number;
  /** For overlapping process tests, block starts while the scenario's .hold-start file exists. */
  readonly holdStart?: boolean;
  /** Test independent starts without depending on elapsed time. */
  readonly holdWorkers?: readonly string[];
  readonly holdHost?: boolean;
  /** Starts for these group workers fail definitely, before anything is sent. */
  readonly rejectWorkers?: readonly string[];
}

const model = (id: string, isDefault = false) => ({ id, label: id, isDefault, aliases: [] });

export const defaultScenarioProviders: ReadonlyArray<ProviderInfo> = [
  {
    id: "claude",
    label: "Claude",
    status: "ready",
    enabled: true,
    models: [model("claude-opus-5-5", true), model("claude-sonnet-5-5")],
  },
  {
    id: "codex",
    label: "Codex",
    status: "ready",
    enabled: true,
    models: [model("gpt-6.2-sol", true), model("gpt-6.1-terra")],
  },
  { id: "copilot", label: "Copilot", status: "unavailable", enabled: false, models: [] },
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, idempotency_key TEXT, model TEXT NOT NULL, cwd TEXT, title TEXT,
  last_message TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS inspections(request TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS answers(agent TEXT,request TEXT,decision TEXT,PRIMARY KEY(agent,request));
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, message_id TEXT UNIQUE,
  prompt TEXT NOT NULL, created_at TEXT NOT NULL
);
`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const replyTo = (scenario: Scenario, prompt: string): string => {
  const rule = scenario.replies?.find((r) => prompt.includes(r.match));
  if (rule !== undefined) return rule.text;
  const last = prompt
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  return `Done: ${(last ?? "").slice(0, 120)}`;
};

const now = () => new Date().toISOString();
const fail = (code: FriendsError["code"], message: string) => new FriendsError({ code, message });
const lastId = (handle: Database, agentId: string) =>
  handle
    .query<{ message_id: string | null }, [string]>(
      "SELECT message_id FROM messages WHERE agent_id=? ORDER BY seq DESC LIMIT 1",
    )
    .get(agentId)?.message_id;
const exists = (handle: Database, id: string) =>
  handle.query("SELECT id FROM agents WHERE id = ?").get(id) !== null;

const seed = (handle: Database, current: Scenario) => {
  for (const session of current.sessions ?? []) {
    handle
      .query(
        "INSERT OR IGNORE INTO agents (id, model, last_message, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(session.id, session.model ?? "codex/gpt-6.2-sol", session.lastMessage ?? "", now());
  }
};

function pending(handle: Database, current: Scenario, turn: TurnRef) {
  const entry = current.sessions?.find((s) => s.id === turn.agentId);
  if (
    (current.host ?? "scripted-host") !== turn.host ||
    !entry?.permission ||
    !entry.request ||
    entry.archived ||
    lastId(handle, turn.agentId) !== turn.messageId ||
    handle
      .query("SELECT 1 FROM answers WHERE agent=? AND request=?")
      .get(turn.agentId, entry.request.id)
  )
    return null;
  handle.run("INSERT OR IGNORE INTO inspections VALUES(?)", [entry.request.id]);
  return toolPermission(turn, entry.request);
}

const before = async (fault: DeliveryFault | undefined, current: Scenario) => {
  if (fault === "unavailable") throw fail("unavailable", "scripted runtime is unreachable");
  if (current.delayMs !== undefined) await sleep(current.delayMs);
  if (fault === "rejected") throw fail("rejected", "scripted runtime rejected the request");
  if (fault === "busy") throw fail("conflict", "scripted session is busy; nothing was sent");
  if (fault === "uncertain-before") throw fail("uncertain", "scripted connection dropped");
};

/** Deterministic runtime for tests and demos without a daemon or credentials. */
export const makeScriptedRuntime = (
  scenarioPath: string,
): RuntimeShape & { readonly close: () => Promise<void> } => {
  let db: Database | null = null;
  const scenario = (): Scenario => JSON.parse(readFileSync(scenarioPath, "utf8")) as Scenario;
  const open = (): Database => {
    if (db !== null) return db;
    const handle = new Database(`${scenarioPath}.state.db`, { create: true, strict: true });
    handle.run("PRAGMA busy_timeout = 10000");
    handle.run("PRAGMA journal_mode = WAL");
    handle.run(SCHEMA);
    db = handle;
    return handle;
  };
  const run = <A>(body: (handle: Database, current: Scenario) => Promise<A> | A) =>
    Effect.tryPromise({
      try: async () => {
        const current = scenario();
        const handle = open();
        seed(handle, current);
        return body(handle, current);
      },
      catch: (error) =>
        error instanceof FriendsError
          ? error
          : fail("failed", `scripted runtime: ${String(error)}`),
    });
  const gate = async (stage: "start" | "host" | `worker-${string}`) => {
    writeFileSync(scenarioPath + "." + stage + "-ready", "", { flag: "wx", mode: 0o600 });
    const deadline = Date.now() + 10000;
    while (existsSync(scenarioPath + ".hold-" + stage)) {
      if (Date.now() >= deadline) throw fail("rejected", "scripted " + stage + " gate timed out");
      await sleep(20);
    }
  };
  return {
    name: "scripted",
    close: async () => {
      db?.close();
      db = null;
    },
    host: () =>
      run(async (_handle, current) => {
        if (current.faults?.host === "unavailable")
          throw fail("unavailable", "scripted runtime is unreachable");
        if (current.holdHost && existsSync(scenarioPath + ".hold-host")) await gate("host");
        return current.host ?? "scripted-host";
      }),
    discover: () =>
      run((handle, current) => {
        if (current.faults?.inspect === "unavailable")
          throw fail("unavailable", "scripted runtime is unreachable");
        const fixtures = new Map(current.sessions?.map((s) => [s.id, s]));
        const rows = handle
          .query("SELECT id, model, cwd, title, created_at FROM agents")
          .all() as Array<{
          id: string;
          model: string;
          cwd: string | null;
          title: string | null;
          created_at: string;
        }>;
        return rows.flatMap((row): LiveSession[] => {
          const entry = fixtures.get(row.id);
          if (entry?.background || entry?.archived) return [];
          return [
            {
              agentId: row.id,
              model: row.model,
              cwd: entry?.cwd ?? row.cwd ?? process.cwd(),
              title: entry?.title ?? row.title ?? "",
              status: entry?.permission ? "permission" : (entry?.status ?? "idle"),
              attention: entry?.attention ?? false,
              updatedAt: entry?.updatedAt ?? row.created_at,
            },
          ];
        });
      }),
    pendingTool: (turn) => run((handle, current) => pending(handle, current, turn)),
    decideTool: (turn, decision) =>
      run((handle, current) => {
        const tool = pending(handle, current, turn);
        if (!tool || tool.fingerprint !== decision.fingerprint || !decision.authorized())
          return false;
        handle.run("INSERT INTO answers VALUES(?,?,?)", [turn.agentId, tool.id, decision.behavior]);
        return true;
      }),
    providers: () => run((_handle, current) => current.providers ?? defaultScenarioProviders),
    start: (request) =>
      run(async (handle, current) => {
        if (request.access === "edit") throw fail("rejected", "scripted sessions are read-only");
        const worker = request.labels["agent-friends.friend"];
        if (worker && current.holdWorkers?.includes(worker)) await gate(`worker-${worker}`);
        if (worker && current.rejectWorkers?.includes(worker))
          throw fail("rejected", `scripted start refused for ${worker}`);
        if (current.holdStart) {
          // Signal after the claim has committed. A separate reader polling the
          // ledger here can race SQLite WAL recovery on a new connection.
          await gate("start");
        }
        await before(current.faults?.start, current);
        const prior = handle
          .query("SELECT idempotency_key AS key FROM agents WHERE id = ?")
          .get(request.agentId) as { key: string | null } | null;
        if (prior !== null && prior.key !== request.idempotencyKey) {
          throw fail("rejected", "agent_request_key_conflict");
        }
        if (prior === null) {
          handle.transaction(() => {
            handle
              .query(
                `INSERT INTO agents (id, idempotency_key, model, cwd, title, last_message, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                request.agentId,
                request.idempotencyKey,
                request.model,
                request.cwd,
                request.title,
                replyTo(current, request.prompt),
                now(),
              );
            handle
              .query(
                "INSERT INTO messages (agent_id, message_id, prompt, created_at) VALUES (?, ?, ?, ?)",
              )
              .run(request.agentId, request.idempotencyKey, request.prompt, now());
          })();
        }
        if (current.faults?.start === "uncertain-after") {
          throw fail("uncertain", "scripted acknowledgement was lost");
        }
      }),
    send: (request) =>
      run(async (handle, current) => {
        if (request.access === "edit") throw fail("rejected", "scripted sessions are read-only");
        await before(current.faults?.send, current);
        if (request.cwd !== undefined) {
          const row = handle
            .query<{ cwd: string | null }, [string]>("SELECT cwd FROM agents WHERE id = ?")
            .get(request.agentId);
          const cwd =
            current.sessions?.find((item) => item.id === request.agentId)?.cwd ?? row?.cwd;
          if (cwd != null && cwd !== request.cwd)
            throw fail("conflict", "Session no longer visible in this workspace; nothing was sent");
        }
        if (request.expected) {
          const row = handle
            .query<{ model: string; cwd: string }, [string]>(
              "SELECT model,cwd FROM agents WHERE id=?",
            )
            .get(request.agentId);
          if (
            row?.model !== request.expected.model ||
            row.cwd !== request.expected.cwd ||
            lastId(handle, request.agentId) !== request.expected.messageId
          )
            throw fail("conflict", "The session changed. Nothing sent.");
        }
        if (!exists(handle, request.agentId)) {
          throw fail("rejected", `no session ${request.agentId}`);
        }
        handle.transaction(() => {
          const inserted = handle
            .query(
              "INSERT OR IGNORE INTO messages (agent_id, message_id, prompt, created_at) VALUES (?, ?, ?, ?)",
            )
            .run(request.agentId, request.messageId, request.prompt, now());
          if (inserted.changes > 0) {
            handle
              .query("UPDATE agents SET last_message = ? WHERE id = ?")
              .run(replyTo(current, request.prompt), request.agentId);
          }
        })();
        if (current.faults?.send === "uncertain-after") {
          throw fail("uncertain", "scripted acknowledgement was lost");
        }
      }),
    awaitTurn: (agentId, timeoutMs, messageId) =>
      run(async (handle, current): Promise<TurnOutcome> => {
        if (current.awaitDelayMs !== undefined) {
          await sleep(Math.min(timeoutMs, current.awaitDelayMs));
          if (current.awaitDelayMs > timeoutMs) return { status: "running" };
        }
        const row = handle.query("SELECT last_message FROM agents WHERE id = ?").get(agentId) as {
          last_message: string | null;
        } | null;
        if (row === null) return { status: "failed", error: `session ${agentId} no longer exists` };
        if (messageId !== null) {
          if (lastId(handle, agentId) !== messageId)
            throw fail("uncertain", "Cannot identify the requested turn. No reply was collected.");
        }
        const message =
          messageId === null
            ? null
            : handle
                .query<{ prompt: string }, [string]>(
                  "SELECT prompt FROM messages WHERE message_id = ?",
                )
                .get(messageId);
        const fault =
          current.faults?.awaitSynthesis && message?.prompt.startsWith("## Final report")
            ? current.faults.awaitSynthesis
            : current.faults?.await;
        switch (fault) {
          case "timeout":
            return { status: "running" };
          case "error":
            return { status: "failed", error: "scripted agent error" };
          case "permission":
            return { status: "needs-attention", detail: "waiting for a permission decision" };
          default:
            return { status: "completed", text: row.last_message ?? "" };
        }
      }),
    inspect: (agentId) =>
      run((handle, current) => {
        if (current.faults?.inspect === "unavailable") {
          throw fail("unavailable", "scripted runtime is unreachable");
        }
        const row = handle.query("SELECT id, model, cwd FROM agents WHERE id = ?").get(agentId) as {
          id: string;
          model: string;
          cwd: string | null;
        } | null;
        return row === null
          ? null
          : {
              agentId: row.id,
              model: row.model,
              status: "idle",
              cwd:
                current.sessions?.find((entry) => entry.id === agentId)?.cwd ??
                row.cwd ??
                undefined,
            };
      }),
  };
};
