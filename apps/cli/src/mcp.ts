import {
  failWith,
  Friends,
  FriendsError,
  HostEnv,
  Ledger,
  Runs,
  sessionBlockerKind,
  suggestWork,
} from "@gettomo/core";
import { previewDelivery } from "@gettomo/runtimes";
import { Effect } from "effect";
import packageJson from "../package.json" with { type: "json" };
import type { CliIo, Services } from "./cli-context.ts";
import { checkWorkspaceVisibility, inspectWorkspaceSessions } from "./panel.ts";
import {
  dispatchRpcMethod,
  errorResponse,
  executeRpc,
  isPlainObject,
  parsePrompt,
  parseTaskId,
  requirePinnedHost,
  RPC_REQUEST_ID,
  type RpcResponse,
  serveLines,
  type StdioOptions,
  validRpcId,
} from "./rpc.ts";

const protocolVersions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const prompt = { type: "string", minLength: 1 };
const taskId = { type: "integer", minimum: 1 };
const target = { type: "string", description: "Friend name or @group" };
const requestId = {
  type: "string",
  pattern: RPC_REQUEST_ID.source,
  description: "Stable across retries of this turn",
};
const waitOptions = {
  wait: { type: "boolean", default: true },
  timeoutMs: { type: "integer", minimum: 1, maximum: 600000, default: 60000 },
  limit: { type: "integer", minimum: 1, maximum: 8, description: "Concurrent group assignments" },
};
const dispatch = { target, prompt, requestId, ...waitOptions };
const schema = (properties: Record<string, object>, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const tools = [
  {
    name: "catalog",
    description: "List available models, Friends and groups on this host.",
    inputSchema: schema({}),
  },
  {
    name: "sessions",
    description: "Inspect live linked sessions and their blockers in this workspace.",
    inputSchema: schema({}),
  },
  {
    name: "runs",
    description: "List group runs in this workspace on this runtime host without advancing them.",
    inputSchema: schema({}),
  },
  {
    name: "suggest",
    description:
      "Suggest a session or Friend without sending. Optionally begin the prompt with @group.",
    inputSchema: schema({ prompt }),
  },
  {
    name: "ask",
    description:
      "Start read-only work. Target a specialist directly or explicitly delegate to @group. Set wait to false to collect later.",
    inputSchema: schema(dispatch, ["target", "prompt", "requestId"]),
  },
  {
    name: "route",
    description:
      "Send to a uniquely matching existing read-only session. Use suggest for advice first.",
    inputSchema: schema(dispatch, ["target", "prompt", "requestId"]),
  },
  {
    name: "resume",
    description: "Send a read-only follow-up to a linked task.",
    inputSchema: schema({ taskId, prompt, requestId, ...waitOptions }, [
      "taskId",
      "prompt",
      "requestId",
    ]),
  },
  {
    name: "collect",
    description: "Collect a reply and settle any pending group assignments without a follow-up.",
    inputSchema: schema({ taskId, ...waitOptions }, ["taskId"]),
  },
  {
    name: "readThread",
    description: "Read recorded turns, worker replies and synthesis for a task.",
    inputSchema: schema({ taskId }),
  },
  {
    name: "previewDelivery",
    description:
      "Preview delivery of a completed local editable task against origin. Does not run checks. Never publishes.",
    inputSchema: schema({ taskId, checks: { type: "array", items: prompt, minItems: 1 } }),
  },
] as const;

type HostPin = { current: string | undefined };

function toolProgram(
  name: (typeof tools)[number]["name"],
  args: Record<string, unknown>,
  pin: HostPin,
  io: CliIo,
): Effect.Effect<unknown, FriendsError, Services> {
  switch (name) {
    case "catalog":
    case "ask":
    case "route":
    case "resume":
      return dispatchRpcMethod(name, args, pin, "mcp");
    case "collect":
      return dispatchRpcMethod("resume", args, pin, "mcp");
    case "readThread":
      return dispatchRpcMethod("thread", args, pin, "mcp");
    case "suggest": {
      const input = parsePrompt(args["prompt"]);
      return requirePinnedHost(pin).pipe(Effect.andThen(suggestWork(input)));
    }
    case "sessions":
      return Effect.gen(function* () {
        const { runtimeHost } = yield* requirePinnedHost(pin);
        const { local } = yield* inspectWorkspaceSessions;
        return {
          sessions: local.flatMap((s) =>
            s.host === runtimeHost && s.friend && s.taskId
              ? [
                  {
                    agentId: s.agentId,
                    friend: s.friend,
                    taskId: s.taskId,
                    status: s.status,
                    taskStatus: s.taskStatus,
                    blocker: sessionBlockerKind(s.status, s.taskStatus),
                    action: s.action,
                  },
                ]
              : [],
          ),
        };
      });
    case "runs":
      return Effect.gen(function* () {
        const { runtime, runtimeHost } = yield* requirePinnedHost(pin);
        const { cwd } = yield* HostEnv;
        const runs = [];
        for (const entry of yield* Runs.listRuns) {
          if (entry._tag === "UnreadableRun")
            return yield* failWith("blocked", "Unreadable run queue.");
          const run = entry.run;
          if (run.host !== runtimeHost || run.runtime !== runtime.name || run.cwd !== cwd) continue;
          const { id, group, lead, state, leadTask, limit, updatedAt } = run;
          runs.push({ id, group, lead, state, leadTask, limit, updatedAt });
        }
        return { runs };
      });
    case "previewDelivery": {
      const id = parseTaskId(args["taskId"]);
      const checks = args["checks"];
      if (
        !Array.isArray(checks) ||
        !checks.length ||
        !checks.every((c) => typeof c === "string" && c.trim())
      ) {
        return failWith("invalid", "Expected proposed checks.");
      }
      return Effect.gen(function* () {
        const ledger = yield* Ledger;
        const conversation = yield* ledger.conversation(id);
        const { runtimeHost } = yield* requirePinnedHost(pin);
        if (conversation.tasks.some((t) => t.host !== runtimeHost))
          return yield* failWith("conflict", "Host mismatch.");
        const base = yield* ledger.getTask(id);
        yield* checkWorkspaceVisibility([base.agentId]);
        const { task, workspace } = yield* Friends.deliverable(id);
        if (workspace.source !== io.cwd)
          return yield* failWith("conflict", "Session no longer visible in this workspace.");
        return yield* Effect.try({
          try: () => {
            const preview = previewDelivery({ task, workspace, checks, env: io.env });
            return {
              taskId: id,
              repo: preview.repo,
              base: preview.base,
              branch: preview.branch,
              files: preview.files.length,
              excluded: preview.excluded.length,
              ignored: preview.ignored.length,
              pullRequests: preview.pullRequests.map(({ number, state }) => ({ number, state })),
            };
          },
          catch: (error) =>
            error instanceof FriendsError
              ? error
              : new FriendsError({ code: "failed", message: "Preview failed." }),
        });
      });
    }
  }
}

export function runMcp(options: StdioOptions): Promise<void> {
  const pin = { current: options.hostId };
  let phase: "initial" | "negotiated" | "ready" = "initial";
  return serveLines(options.io, async (line): Promise<RpcResponse | null> => {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      return errorResponse(null, -32700, "Invalid JSON.", "invalid");
    }
    if (
      !isPlainObject(request) ||
      request["jsonrpc"] !== "2.0" ||
      typeof request["method"] !== "string"
    ) {
      return errorResponse(null, -32600, "Invalid JSON-RPC request.", "invalid");
    }
    const { id, method, params } = request;
    if (id === undefined) {
      if (method === "notifications/initialized" && phase === "negotiated") phase = "ready";
      return null;
    }
    if (!validRpcId(id)) return errorResponse(null, -32600, "Invalid request ID.", "invalid");
    const ok = (result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result });
    const invalid = () => errorResponse(id, -32602, "Invalid MCP parameters.", "invalid");
    if (params !== undefined && !isPlainObject(params)) return invalid();
    if (method === "ping") return ok({});
    if (method === "initialize") {
      const version = params?.["protocolVersion"];
      if (
        phase !== "initial" ||
        typeof version !== "string" ||
        !isPlainObject(params?.["capabilities"]) ||
        !isPlainObject(params?.["clientInfo"])
      )
        return invalid();
      phase = "negotiated";
      return ok({
        protocolVersion: protocolVersions.includes(version) ? version : protocolVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: "gettomo", version: packageJson.version },
      });
    }
    if (phase !== "ready") return errorResponse(id, -32002, "Server not initialized.", "usage");
    if (method === "tools/list") return ok({ tools });
    if (method !== "tools/call") return errorResponse(id, -32601, "Unknown MCP method.", "usage");
    const tool = tools.find((t) => t.name === params?.["name"]);
    if (!tool) return invalid();
    const args = params?.["arguments"] === undefined ? {} : params["arguments"];
    const failure = (text: string) => ok({ isError: true, content: [{ type: "text", text }] });
    const { properties, required } = tool.inputSchema;
    if (
      !isPlainObject(args) ||
      Object.keys(args).some((k) => !Object.hasOwn(properties, k)) ||
      required.some((k) => !Object.hasOwn(args, k))
    ) {
      return failure("Invalid tool arguments.");
    }
    if (options.startupError) return failure("Check local GetTomo configuration.");
    const response = await executeRpc(id, options, () =>
      toolProgram(tool.name, args, pin, options.io),
    );
    if ("error" in response) {
      const { code } = response.error.data;
      return failure(
        code === "invalid" || code === "usage"
          ? "Invalid tool arguments."
          : code + ": " + response.error.message,
      );
    }
    return ok({ content: [{ type: "text", text: JSON.stringify(response.result) }] });
  });
}
