import { join } from "node:path";
import { Effect } from "effect";
import {
  type AgentRuntime,
  FriendsError,
  runtimeName,
  type LiveSession,
  type SendMessage,
  type StartSession,
  type TurnOutcome,
} from "@gettomo/core";
import type { Environment } from "@gettomo/platform";
import { almaClient, conflict } from "./alma-client.ts";
import { type AlmaSession, digest, openAlmaStore } from "./alma-store.ts";

type Runtime = (typeof AgentRuntime)["Service"];
type Store = NonNullable<ReturnType<typeof openAlmaStore>>;
type Client = ReturnType<typeof almaClient>;
type Messages = Awaited<ReturnType<Client["messages"]>>;
interface Options {
  home: string;
  env: Environment;
  cwd: string;
  readonly?: boolean;
}
const uncertain = () =>
  new FriendsError({
    code: "uncertain",
    message: "Cannot verify this Alma turn. Inspect its thread before continuing. Do not resend.",
  });
const changed = () => conflict("Alma session changed or is busy. Nothing was sent.");
const head = (s: AlmaSession) => s.deliveries.at(-1)!;
const sameHistory = (s: AlmaSession, rows: Messages) =>
  rows.length === s.count && digest(rows) === s.history;
function verifyTurn(s: AlmaSession, rows: Messages) {
  const user = rows[s.count];
  if (
    !sameHistory(s, rows.slice(0, s.count)) ||
    !user ||
    user.role !== "user" ||
    user.receipt !== head(s) ||
    user.parts.length !== 1 ||
    digest(user.text) !== s.prompt ||
    (s.user !== null && user.id !== s.user) ||
    rows.length > s.count + 2 ||
    (rows[s.count + 1] && rows[s.count + 1]?.role !== "assistant")
  )
    throw uncertain();
  return user.id;
}
async function idle(client: Client, s: AlmaSession) {
  await client.preflight(s);
  const rows = await client.messages(s);
  if ((await client.host()) !== s.host || (await client.workspace(s.cwd)) !== s.workspace)
    throw changed();
  const status = await client.status(s);
  if (
    !sameHistory(s, rows) ||
    status.busy ||
    (s.count === 0
      ? status.state !== "idle"
      : status.state !== "done" || status.reply?.messageId !== rows.at(-1)?.id)
  )
    throw changed();
}
async function deliver(client: Client, db: Store, s: AlmaSession, text: string) {
  try {
    const receipt = await client.send(s, text);
    // Pin an explicit acknowledgement before reading the thread. A later
    // inspection must not silently adopt a different native message id.
    const acknowledged = receipt ? db.save(s, { ...s, user: receipt, state: "accepted" }) : s;
    const user = verifyTurn(acknowledged, await client.messages(s));
    if (!receipt) db.save(s, { ...s, user, state: "accepted" });
  } catch {
    throw uncertain();
  }
}

export function makeAlmaRuntime({
  env,
  cwd,
  home,
  readonly = false,
}: Options): Runtime & { close: () => Promise<void> } {
  let store: Store | null = null;
  let pinned: string | undefined;
  const use = <T>(action: (client: Client, host: string, db: () => Store | null) => Promise<T>) =>
    Effect.tryPromise({
      try: async () => {
        const client = almaClient(env);
        const host = await client.host();
        pinned ??= host;
        if (host !== pinned) throw changed();
        return action(
          client,
          host,
          () => (store ??= openAlmaStore(join(home, "alma.db"), host, readonly)),
        );
      },
      catch: (e) =>
        e instanceof FriendsError
          ? e
          : new FriendsError({
              code: "blocked",
              message: "Cannot verify the local Alma session store.",
            }),
    });
  function requireLocal(s: AlmaSession | null | undefined): asserts s is AlmaSession {
    if (!s?.thread || s.cwd !== cwd) throw conflict("Alma session is not in this project.");
  }
  async function dispatch(
    client: Client,
    host: string,
    db: Store | null,
    input: StartSession | SendMessage,
  ) {
    if (readonly || !db || input.access !== "read-only")
      throw conflict("Alma supports read-only sessions only.");
    const text = input.prompt.trim();
    if (!text || text.length > 100000)
      throw new FriendsError({ code: "rejected", message: "Alma requires 1–100000 characters." });
    if (input.cwd !== undefined && input.cwd !== cwd) throw changed();
    const workspace = await client.workspace(cwd);
    const next = { user: null, prompt: digest(text), updatedAt: new Date().toISOString() };
    if ("idempotencyKey" in input) {
      await client.checkModel(input.model);
      const initial = db.save(null, {
        ...next,
        host,
        cwd,
        workspace,
        agent: input.agentId,
        title: input.title,
        model: input.model,
        thread: null,
        state: "creating",
        history: digest([]),
        count: 0,
        deliveries: [input.idempotencyKey],
      });
      // Creation cannot be replayed by key. Reserve before POST and never
      // adopt a thread found by title if the server response is lost.
      try {
        const thread = await client.create(initial);
        const created = db.save(initial, { ...initial, thread, state: "sending" });
        await idle(client, created);
        return await deliver(client, db, created, text);
      } catch {
        throw uncertain();
      }
    }
    const prior = db.get(input.agentId);
    requireLocal(prior);
    const check = input.expected;
    if (
      prior.workspace !== workspace ||
      prior.state !== "completed" ||
      input.lastMessageId !== head(prior) ||
      (check &&
        (check.messageId !== head(prior) || check.model !== prior.model || check.cwd !== cwd))
    )
      throw changed();
    await client.checkModel(prior.model);
    await idle(client, prior);
    const session = db.save(prior, {
      ...prior,
      ...next,
      state: "sending",
      deliveries: [...prior.deliveries, input.messageId],
    });
    return deliver(client, db, session, text);
  }
  async function inspect(client: Client, s: AlmaSession): Promise<LiveSession> {
    requireLocal(s);
    if ((await client.workspace(cwd)) !== s.workspace) throw changed();
    const rows = await client.messages(s);
    if (s.state === "completed") {
      if (!sameHistory(s, rows)) throw changed();
    } else verifyTurn(s, rows);
    const status = await client.status(s);
    const failed = status.state === "error" || status.state === "stopped";
    return {
      agentId: s.agent,
      cwd,
      model: s.model,
      title: s.title,
      updatedAt: s.updatedAt,
      status: failed ? "error" : status.busy ? "running" : "idle",
      attention: failed,
    };
  }
  return {
    name: runtimeName.alma,
    close: async () => {
      store?.close();
      store = null;
      pinned = undefined;
    },
    host: () => use(async (_, host) => host),
    providers: () => use((client) => client.providers()),
    start: (input) => use((client, host, db) => dispatch(client, host, db(), input)),
    send: (input) => use((client, host, db) => dispatch(client, host, db(), input)),
    validateSession: (agent, messages, access) =>
      use(async (_, __, db) => {
        const s = db()?.get(agent);
        requireLocal(s);
        if (
          access !== "read-only" ||
          s.state !== "completed" ||
          s.deliveries.length !== messages.length ||
          new Set(messages).size !== messages.length ||
          !s.deliveries.every((m) => messages.includes(m))
        )
          throw changed();
        return head(s);
      }),
    inspect: (agent) =>
      use(async (client, _, db) => {
        const s = db()?.get(agent);
        return s?.thread ? inspect(client, s) : null;
      }),
    discover: () =>
      use(async (client, _, db) => {
        const sessions: LiveSession[] = [];
        for (const s of db()?.list() ?? []) {
          if (s.cwd !== cwd || !s.thread) continue;
          try {
            sessions.push(await inspect(client, s));
          } catch {
            sessions.push({
              agentId: s.agent,
              cwd,
              model: s.model,
              title: s.title,
              updatedAt: s.updatedAt,
              status: "unavailable",
              attention: true,
            });
          }
        }
        return sessions;
      }),
    awaitTurn: (agent, timeout, message) =>
      use(async (client, host, db): Promise<TurnOutcome> => {
        const database = db();
        const s = database?.get(agent);
        requireLocal(s);
        if (!database || head(s) !== message || (await client.workspace(cwd)) !== s.workspace)
          throw uncertain();
        const deadline = Date.now() + timeout;
        for (;;) {
          const status = await client.status(s);
          if (!status.busy) {
            if ((await client.host()) !== host) throw uncertain();
            const rows = await client.messages(s);
            if (s.state === "completed") {
              if (!sameHistory(s, rows)) throw uncertain();
            } else verifyTurn(s, rows);
            if (status.state === "error" || status.state === "stopped")
              return { status: "failed", error: "Alma stopped or failed to answer." };
            const answer = rows.at(-1);
            if (
              status.state !== "done" ||
              !answer ||
              answer.role !== "assistant" ||
              status.reply?.messageId !== answer.id ||
              typeof status.reply.text !== "string" ||
              !status.reply.text.trim() ||
              !(
                answer.text.trim() === status.reply.text.trim() ||
                answer.parts
                  .filter((p) => p.type === "text")
                  .at(-1)
                  ?.text?.trim() === status.reply.text.trim()
              )
            )
              throw uncertain();
            if (!readonly && s.state !== "completed")
              database.save(s, {
                ...s,
                state: "completed",
                history: digest(rows),
                count: rows.length,
              });
            return { status: "completed", text: status.reply.text };
          }
          if (Date.now() >= deadline) return { status: "running" };
          await Bun.sleep(Math.min(350, deadline - Date.now()));
        }
      }),
  };
}
