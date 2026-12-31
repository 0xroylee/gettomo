import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomic, type Environment } from "@gettomo/platform";
import {
  createWorktree,
  editLeaseActive,
  guardEdit,
  verifyWorktree,
  sourceCheckout,
  changedFiles,
  type WorktreeRecord,
} from "./worktree.ts";
import { problem } from "./terminal-host.ts";
import { uuid } from "./terminal-store.ts";
import {
  createPaseoClient,
  DaemonRpcError,
  type PaseoClient,
  type PaseoAgentHandle,
} from "@getpaseo/client";
import {
  type AgentRuntime,
  type ErrorCode,
  FriendsError,
  isPaseoEndpoint,
  PASEO_URL_REQUIREMENT,
  type LiveSession,
  type ProviderInfo,
  type PaseoCodexEditMode,
  type PaseoEditModes,
  parseModelRef,
  sessionAccess,
  type TurnOutcome,
  type TurnRef,
} from "@gettomo/core";
import { Effect } from "effect";
import { toolPermissions } from "./tool-permission.ts";

type RuntimeShape = (typeof AgentRuntime)["Service"];

export const DEFAULT_PASEO_URL = "ws://127.0.0.1:6767/ws";

export const isValidPaseoUrl = (value: string): boolean => {
  if (value.trim() !== value || /\p{Cc}/u.test(value) || /[?#]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return isPaseoEndpoint(url);
  } catch {
    return false;
  }
};

export interface PaseoRuntimeOptions {
  readonly url: string;
  readonly home?: string;
  readonly env?: Environment;
  readonly readonly?: boolean;
  readonly codexEditMode?: PaseoCodexEditMode | undefined;
  readonly editModes?: PaseoEditModes | undefined;
  readonly connectTimeoutMs?: number;
  readonly providersTimeoutMs?: number;
  readonly createClient?: typeof createPaseoClient;
}

/** Wraps a connection failure so it is reported as `unavailable`: nothing reached the host. */
class Unreachable extends Error {}

const describe = (error: unknown): string =>
  error instanceof DaemonRpcError
    ? error.userMessage || error.message
    : error instanceof Error
      ? error.message
      : String(error);

const failWith = (code: ErrorCode, action: string) => (error: unknown) =>
  new FriendsError({ code, message: `${action}: ${describe(error)}` });

const editLabel = "gettomo.edit";
const invalidTree = () =>
  problem("blocked", "Paseo workspace identity changed. Inspect the original worktree.");

const mismatch = () =>
  new FriendsError({
    code: "uncertain",
    message:
      "Paseo cannot identify the requested turn. No reply was collected. Inspect the session in Paseo.",
  });

async function matchingTail(handle: PaseoAgentHandle, messageId: string | readonly string[]) {
  const page = await handle.timeline
    .refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    })
    .catch(() => {
      throw mismatch();
    });
  if (
    page.error ||
    page.gap ||
    page.staleCursor ||
    page.reset ||
    page.hasNewer ||
    page.agentId !== handle.id
  )
    throw mismatch();
  const users = page.entries.filter((e) => e.item.type === "user_message");
  const first = users[0];
  if (
    users.length !== 1 ||
    !first?.turnId ||
    first.item.type !== "user_message" ||
    !(typeof messageId === "string" ? [messageId] : messageId).includes(
      first.item.clientMessageId ?? first.item.messageId ?? "",
    )
  )
    throw mismatch();
  return { page, first };
}

function assistantReply({ page, first }: Awaited<ReturnType<typeof matchingTail>>) {
  const last = page.entries.findLast((e) => e.item.type === "assistant_message");
  if (
    last?.item.type !== "assistant_message" ||
    last.turnId !== first.turnId ||
    last.seqStart <= first.seqEnd
  )
    return undefined;
  return last.item.text;
}

async function verifiedTools(client: PaseoClient, turn: TurnRef) {
  if ((await client.hosts.list()).self?.serverId !== turn.host) return null;
  const handle = client.agents.ref(turn.agentId);
  const { page, first } = await matchingTail(handle, turn.messageId);
  const agent = page.agent;
  if (
    !agent ||
    agent.id !== turn.agentId ||
    agent.archivedAt ||
    agent.providerUnavailable ||
    (agent.activeTurn && agent.activeTurn.turnId !== first.turnId)
  )
    return null;
  const tools = toolPermissions(turn, agent.pendingPermissions);
  return tools ? { handle, tools } : null;
}

/** The host accepted and answered with an error, so the request was not carried out. */
const deliveryFailure = (action: string) => (error: unknown) =>
  new FriendsError({
    code: error instanceof DaemonRpcError ? "rejected" : "uncertain",
    message: `${action}: ${describe(error)}`,
  });

/** Read-only query failure: transport/disconnect errors are unavailable; daemon RPC rejections are failed. */
const readFailure = (action: string) => (error: unknown) =>
  new FriendsError({
    code: error instanceof DaemonRpcError ? "failed" : "unavailable",
    message: `${action}: ${describe(error)}`,
  });

const workspace = ({ path, base, source }: WorktreeRecord) => ({ path, base, source });

// The owner must select a mode explicitly. Lookup failures happen before any send,
// so they must not turn into uncertain deliveries or silently fall back to a default.
async function offersEditMode(client: PaseoClient, provider: string, cwd: string, modeId: string) {
  try {
    const catalog = await client.providers.listModes(provider, { cwd });
    return (
      catalog.error == null &&
      catalog.provider === provider &&
      catalog.modes?.some((mode) => mode.id === modeId)
    );
  } catch {
    return false;
  }
}

/** Runtime adapter for a Paseo daemon, through the public `@getpaseo/client` SDK. */
export const makePaseoRuntime = (
  options: PaseoRuntimeOptions,
): RuntimeShape & { readonly close: () => Promise<void> } => {
  let connecting: Promise<PaseoClient> | null = null;
  let activeClient: PaseoClient | null = null;
  let hostId: string | null = null;
  let pinnedHostId: string | null = null;
  let hostMismatch = false;

  // The daemon owns permissions. Only a local daemon can use a worktree on this machine.
  const { home, env } = options;
  const local =
    isValidPaseoUrl(options.url) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(options.url).hostname);
  const editing = Boolean(home && env && local && !options.readonly);
  function treeFor(id: string, cwd?: string, marked = false) {
    if (!home || !env || !uuid.test(id)) {
      if (marked) throw invalidTree();
      return null;
    }
    const dir = join(realpathSync(home), "worktrees");
    const file = join(dir, id + ".json");
    if (!existsSync(file)) {
      if (marked || cwd === join(dir, id)) throw invalidTree();
      return null;
    }
    const record: WorktreeRecord = JSON.parse(readFileSync(file, "utf8"));
    if (
      !local ||
      !hostId ||
      record.agent !== id ||
      record.host !== hostId ||
      record.path !== join(dir, id) ||
      (cwd !== undefined && record.path !== cwd) ||
      !/^[a-f0-9]{40,64}$/.test(record.base) ||
      sourceCheckout(env, record.source).repo !== record.repo
    )
      throw invalidTree();
    verifyWorktree(env, record);
    return record;
  }
  function prepare(id: string, cwd: string) {
    if (!home || !env || !editing || !uuid.test(id) || !hostId) throw invalidTree();
    const previous = treeFor(id);
    const from = sourceCheckout(env, cwd);
    if (previous) {
      if (previous.source !== from.source) throw invalidTree();
      return previous.path;
    }
    const made = createWorktree(env, home, id, from);
    const record: WorktreeRecord = {
      agent: id,
      host: hostId,
      ...from,
      ...made,
      created: Date.now(),
    };
    writePrivateFileAtomic(made.path + ".json", JSON.stringify(record));
    return made.path;
  }

  async function identify(client: PaseoClient) {
    if (hostId !== null) return hostId;
    const directory = await client.hosts.list();
    const id = directory.self?.serverId;
    if (typeof id !== "string" || id === "") {
      throw new FriendsError({
        code: "failed",
        message: "Paseo did not report a host ID",
      });
    }
    pinnedHostId ??= id;
    hostId = id;
    return id;
  }

  const connect = (): Promise<PaseoClient> => {
    if (connecting === null) {
      const client = (options.createClient ?? createPaseoClient)({
        url: options.url,
        clientId: "gettomo-cli",
        reconnect: { enabled: false },
        connectTimeoutMs: options.connectTimeoutMs ?? 5_000,
      });
      activeClient = client;
      const attempt: Promise<PaseoClient> = client.connect().then(
        () => client,
        (error: unknown) => {
          if (connecting === attempt) connecting = null;
          if (activeClient === client) activeClient = null;
          void client.close().catch(() => undefined);
          throw error;
        },
      );
      connecting = attempt;
    }
    return connecting;
  };

  const call = <A>(
    use: (client: PaseoClient) => Promise<A>,
    failure: (error: unknown) => FriendsError,
  ): Effect.Effect<A, FriendsError> =>
    Effect.tryPromise({
      try: async () => {
        if (!isValidPaseoUrl(options.url))
          throw new FriendsError({ code: "usage", message: PASEO_URL_REQUIREMENT });
        if (hostMismatch)
          throw new FriendsError({
            code: "conflict",
            message: "Paseo host changed after reconnect.",
          });
        let client: PaseoClient;
        try {
          const needsVerification =
            connecting === null || (hostId === null && pinnedHostId !== null);
          client = await connect();
          let verify = needsVerification;
          if (
            typeof client.getConnectionState === "function" &&
            client.getConnectionState().status !== "connected"
          ) {
            if (activeClient === client) activeClient = null;
            connecting = null;
            hostId = null;
            void client.close().catch(() => undefined);
            client = await connect();
            verify = true;
          }
          if (verify && pinnedHostId !== null) {
            const id = (await client.hosts.list()).self?.serverId;
            if (typeof id !== "string" || id === "")
              throw new FriendsError({ code: "failed", message: "Paseo did not report a host ID" });
            if (id !== pinnedHostId) {
              hostMismatch = true;
              throw new FriendsError({
                code: "conflict",
                message: "Paseo host changed after reconnect.",
              });
            }
            hostId = id;
          }
        } catch (error) {
          if (error instanceof FriendsError) throw error;
          throw new Unreachable();
        }
        return use(client);
      },
      catch: (error) =>
        error instanceof Unreachable
          ? new FriendsError({
              code: "unavailable",
              message: `cannot reach Paseo at ${options.url}`,
            })
          : error instanceof FriendsError
            ? error
            : failure(error),
    });

  return {
    name: "paseo",
    editing,
    verifyWorkspace: (id) =>
      Effect.try({
        try: () => {
          const tree = treeFor(id);
          if (!tree) throw invalidTree();
          return workspace(tree);
        },
        catch: invalidTree,
      }),
    workspaceChanges: (tree) =>
      Effect.try({ try: () => changedFiles(env ?? {}, tree), catch: invalidTree }),
    close: async () => {
      const client = activeClient;
      const pending = connecting;
      activeClient = null;
      connecting = null;
      hostId = null;
      hostMismatch = false;
      void pending?.catch(() => undefined);
      if (client !== null) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 250);
          timer.unref?.();
        });
        try {
          await Promise.race([client.close().catch(() => undefined), timeout]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    },
    host: () => call(identify, readFailure("cannot read the Paseo host ID")),
    subscribe: async (notify) => {
      const client = await connect();
      const { subscription } = await client.agents.list({ scope: "active", subscribe: {} });
      subscription.subscribe({ snapshot: notify, update: notify });
      return async () => {
        await subscription.release();
      };
    },
    discover: () =>
      call(
        async (client) => {
          const rows = new Map<string, LiveSession>();
          const cursors = new Set<string>();
          let cursor: string | undefined;
          for (;;) {
            const { entries, pageInfo } = await client.agents.list({
              scope: "active",
              page: cursor ? { limit: 200, cursor } : { limit: 200 },
            });
            for (const { agent } of entries) {
              if (agent.archivedAt || agent.background || agent.internal) continue;
              const status =
                agent.pendingPermissions.length || agent.attentionReason === "permission"
                  ? "permission"
                  : agent.providerUnavailable
                    ? "unavailable"
                    : agent.status === "initializing" || agent.activeTurn || agent.nextTurnPending
                      ? "running"
                      : agent.status;
              rows.set(agent.id, {
                agentId: agent.id,
                cwd: agent.cwd,
                title: agent.title ?? "",
                status,
                model: agent.model ? `${agent.provider}/${agent.model}` : null,
                updatedAt: agent.updatedAt,
                attention: Boolean(agent.requiresAttention),
              });
            }
            if (!pageInfo.hasMore) break;
            if (!pageInfo.nextCursor || cursors.has(pageInfo.nextCursor)) {
              throw new FriendsError({
                code: "unavailable",
                message: "Paseo returned an incomplete session directory. Retry discovery.",
              });
            }
            cursor = pageInfo.nextCursor;
            cursors.add(cursor);
          }
          return [...rows.values()];
        },
        failWith("unavailable", "cannot discover Paseo sessions"),
      ),
    pendingTools: (turn) =>
      call(
        async (client) => (await verifiedTools(client, turn))?.tools ?? null,
        failWith("unavailable", "Cannot verify permission"),
      ),
    decideTool: (turn, decision) =>
      call(
        async (client) => {
          const found = await verifiedTools(client, turn);
          const tool = found?.tools.find((item) => item.fingerprint === decision.fingerprint);
          if (!found || !tool || !decision.authorized()) return false;
          const response = { behavior: decision.behavior };
          await found.handle.respondToPermission({ requestId: tool.id, response });
          return true;
        },
        failWith("uncertain", "Check permission status in Paseo"),
      ),
    providers: () =>
      call(async (client) => {
        const snapshot = await client.providers.waitForReady({
          timeoutMs: options.providersTimeoutMs ?? 20_000,
        });
        return snapshot.entries.map(
          (entry): ProviderInfo => ({
            id: entry.provider,
            label: entry.label ?? entry.provider,
            status: entry.status,
            enabled: entry.enabled,
            models: (entry.models ?? [])
              .filter((model) => model.isSelectable !== false)
              .map((model) => ({
                id: model.id,
                label: model.label,
                isDefault: model.isDefault === true,
                aliases: model.aliases ?? [],
              })),
          }),
        );
      }, readFailure("cannot list Paseo providers")),
    start: (request) =>
      call(async (client) => {
        const edit = request.access === sessionAccess.edit;
        const lease = edit && env?.["GETTOMO_EDIT_LEASE"];
        if (lease && !editLeaseActive(lease)) throw problem("rejected", "Edit lease expired.");
        const cwd = edit ? prepare(request.agentId, request.cwd) : request.cwd;
        const provider = edit && editing ? parseModelRef(request.model)?.provider : undefined;
        let modeId: string | undefined = provider === "codex" ? options.codexEditMode : undefined;
        if (provider && options.editModes && Object.hasOwn(options.editModes, provider)) {
          modeId = options.editModes[provider];
          if (!modeId || !(await offersEditMode(client, provider, cwd, modeId)))
            throw problem(
              "unavailable",
              "Paseo could not confirm the configured edit mode. Check paseoEditModes in config.yaml.",
            );
          if (lease && !editLeaseActive(lease)) throw problem("rejected", "Edit lease expired.");
          // The mode lookup yielded control. Recheck ownership before sending the prompt.
          treeFor(request.agentId, cwd, true);
        }
        const handle = await client.agents.create({
          agentId: request.agentId,
          idempotencyKey: request.idempotencyKey,
          clientMessageId: request.idempotencyKey,
          cwd,
          config: { provider: request.model, ...(modeId ? { modeId } : {}) },
          title: request.title,
          prompt: request.prompt,
          labels: {
            ...request.labels,
            ...(edit ? { [editLabel]: "true" } : {}),
          },
        });
        if (handle.id !== request.agentId) {
          throw new FriendsError({
            code: "uncertain",
            message: `Paseo started session ${handle.id} instead of ${request.agentId}; attach it with 'gettomo link <task> --agent ${handle.id}' if it is yours`,
          });
        }
        if (handle.status === "error" || handle.status === "closed") {
          throw new FriendsError({
            code: "rejected",
            message: `Paseo created session ${handle.id} but it did not accept the prompt: ${handle.lastError ?? handle.status}`,
          });
        }
      }, deliveryFailure("Paseo did not confirm the new session")),
    send: (request) =>
      call(async (client) => {
        const handle = client.agents.ref(request.agentId);
        const found = await handle.refresh();
        if (found === null) {
          throw new FriendsError({
            code: "rejected",
            message: `session ${request.agentId} no longer exists; nothing was sent`,
          });
        }
        const { agent } = found;
        if (home && uuid.test(agent.id)) await identify(client);
        const tree = treeFor(agent.id, agent.cwd, agent.labels?.[editLabel] === "true");
        if (Boolean(tree) !== (request.access === sessionAccess.edit) || (tree && !editing))
          throw problem("conflict", "Session access changed. Repeat the original --edit setting.");
        if (request.cwd !== undefined && (tree?.source ?? agent.cwd) !== request.cwd)
          throw new FriendsError({
            code: "conflict",
            message: "Session no longer visible in this workspace; nothing was sent",
          });
        if (
          agent.archivedAt ||
          agent.providerUnavailable ||
          agent.pendingPermissions.length ||
          agent.attentionReason === "permission"
        ) {
          throw new FriendsError({
            code: "conflict",
            message: `session ${request.agentId} needs attention in Paseo; nothing was sent`,
          });
        }
        if (
          agent.status === "running" ||
          agent.status === "initializing" ||
          agent.activeTurn ||
          agent.nextTurnPending
        ) {
          throw new FriendsError({
            code: "conflict",
            message: `session ${request.agentId} is busy with another turn; nothing was sent. Retry after it finishes`,
          });
        }
        if (tree) {
          const tail = request.deliveredMessageIds
            ? await matchingTail(handle, request.deliveredMessageIds).catch(() => null)
            : null;
          if (
            !tail ||
            tail.page.agent?.cwd !== tree.path ||
            tail.page.agent.status !== "idle" ||
            assistantReply(tail) === undefined
          )
            throw problem(
              "conflict",
              "The editable session changed since its last verified turn. Nothing was sent.",
            );
        }
        if (request.expected) {
          const matched = await matchingTail(handle, request.expected.messageId).catch(() => null);
          const snapshot = matched?.page.agent;
          // Paseo can close an inactive leader while its workers are still
          // running. Require the exact saved assignment reply before wake-up.
          const finishedLeader =
            snapshot?.status === "closed" &&
            snapshot.attentionReason === "finished" &&
            !!request.expected.synthesisReply &&
            !!matched &&
            assistantReply(matched) === request.expected.synthesisReply;
          if (
            !snapshot ||
            (snapshot.status !== "idle" && !finishedLeader) ||
            snapshot.id !== request.agentId ||
            snapshot.cwd !== request.expected.cwd ||
            `${snapshot.provider}/${snapshot.model}` !== request.expected.model ||
            snapshot.archivedAt ||
            snapshot.providerUnavailable ||
            snapshot.pendingPermissions.length ||
            snapshot.attentionReason === "permission" ||
            snapshot.activeTurn ||
            snapshot.nextTurnPending
          )
            throw new FriendsError({
              code: "conflict",
              message: "The session changed or could not be verified. Nothing sent.",
            });
        }
        const lease = tree && env?.["GETTOMO_EDIT_LEASE"];
        if (lease && !editLeaseActive(lease)) throw problem("rejected", "Edit lease expired.");
        // Queue rather than interrupt, so a turn that starts after the check is never cut short.
        await handle.send(request.prompt, {
          messageId: request.messageId,
          activeTurnBehavior: "queue",
        });
      }, deliveryFailure("Paseo did not confirm the message")),
    awaitTurn: (agentId, timeoutMs, messageId) =>
      Effect.tryPromise({
        try: async (): Promise<TurnOutcome> => {
          if (!isValidPaseoUrl(options.url))
            throw new FriendsError({ code: "usage", message: PASEO_URL_REQUIREMENT });
          if (hostMismatch)
            throw new FriendsError({
              code: "conflict",
              message: "Paseo host changed after reconnect.",
            });
          const budgetMs = Math.max(1, timeoutMs);
          const deadline = Date.now() + budgetMs;
          const inner = Effect.runPromise(
            Effect.result(
              call(async (client): Promise<TurnOutcome> => {
                if (deadline - Date.now() <= 0) return { status: "running" };
                const handle = client.agents.ref(agentId);
                const found = await handle.refresh();
                if (found === null)
                  return { status: "failed", error: `session ${agentId} no longer exists` };
                const rem = deadline - Date.now();
                if (rem <= 0) return { status: "running" };
                const lease = env?.["GETTOMO_EDIT_LEASE"];
                const result = await guardEdit(
                  lease,
                  handle.waitForFinish(rem),
                  async (pending) => {
                    if (
                      !messageId ||
                      !editing ||
                      (await client.hosts.list()).self?.serverId !== hostId
                    )
                      throw mismatch();
                    const tree = treeFor(agentId);
                    // Fetch the authoritative turn last, after host and disk checks.
                    const { page, first } = await matchingTail(handle, messageId);
                    const agent = page.agent;
                    if (
                      !agent ||
                      agent.id !== agentId ||
                      agent.archivedAt ||
                      agent.nextTurnPending ||
                      agent.activeTurn?.turnId !== first.turnId ||
                      !tree ||
                      tree.path !== agent.cwd ||
                      !pending() ||
                      Date.now() >= deadline
                    )
                      throw mismatch();
                    // The public SDK's reload interrupts the active turn without
                    // sending another prompt. Never reload a different turn.
                    await handle.reload();
                  },
                );
                if (!result)
                  return { status: "failed", error: "Edit lease ended during this turn." };
                if (result.status === "timeout") return { status: "running" };
                let text = result.lastMessage ?? "";
                if (messageId !== null) {
                  // The wait is a wake-up, not evidence that this dispatch finished.
                  // Check the whole authoritative tail, including its user-message boundary.
                  const tail = await matchingTail(handle, messageId);
                  const { page } = tail;
                  if (result.status === "idle") {
                    if (
                      page.agent?.activeTurn ||
                      page.agent?.nextTurnPending ||
                      page.agent?.status !== "idle"
                    )
                      throw mismatch();
                    const reply = assistantReply(tail);
                    if (reply === undefined) throw mismatch();
                    text = reply;
                  }
                }
                switch (result.status) {
                  case "idle":
                    if (lease && !editLeaseActive(lease))
                      return { status: "failed", error: "Edit lease ended during this turn." };
                    return { status: "completed", text };
                  case "error":
                    return {
                      status: "failed",
                      error: result.error ?? "the agent reported an error",
                    };
                  case "permission":
                    return {
                      status: "needs-attention",
                      detail: "waiting for a permission decision in Paseo",
                    };
                }
              }, readFailure("cannot wait for the session")),
            ),
          ).then((outcome) => {
            if (outcome._tag === "Failure") throw outcome.failure;
            return outcome.success;
          });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<TurnOutcome>((resolve) => {
            timer = setTimeout(() => {
              void inner.catch(() => undefined);
              resolve({ status: "running" });
            }, budgetMs);
            timer.unref?.();
          });
          try {
            return await Promise.race([inner, timeout]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        },
        catch: (error) =>
          error instanceof FriendsError ? error : readFailure("cannot wait for the session")(error),
      }),
    inspect: (agentId) =>
      call(async (client) => {
        const found = await client.agents.ref(agentId).refresh();
        if (found === null) return null;
        const { agent } = found;
        if (home && uuid.test(agent.id)) await identify(client);
        const tree = treeFor(agent.id, agent.cwd, agent.labels?.[editLabel] === "true");
        return {
          ...(tree ? { access: "edit" as const, workspace: workspace(tree) } : {}),
          agentId: agent.id,
          cwd: agent.cwd,
          model: agent.model === null ? null : `${agent.provider}/${agent.model}`,
          status: agent.status,
        };
      }, readFailure("cannot read the session")),
  };
};
