import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { FriendsError, runtimeName, type ProviderInfo, type ProviderModel } from "@gettomo/core";
import { findExecutable, type Environment } from "@gettomo/platform";
import type { AlmaSession } from "./alma-store.ts";

export const conflict = (message: string) => new FriendsError({ code: "conflict", message });
const unavailable = () =>
  new FriendsError({
    code: "unavailable",
    message:
      "Cannot read Alma. Check that the local Alma server is running and its CLI is on PATH.",
  });
const tools = ["Read", "Glob", "Grep"] as const;
const nativeModel = (s: AlmaSession) => s.model.replace("/", ":");
const endpoint = (s: AlmaSession) => "/threads/" + s.thread;
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value);

interface Model {
  providerId: string;
  providerType: string;
  providerName: string;
  id: string;
  name: string;
}
interface Workspace {
  id: string;
  path: string;
  remoteHostId?: string;
  archivedAt?: string;
}
interface Thread {
  id: string;
  title: string;
  model: string;
  workspaceId: string;
  tools: string[] | null;
  archived?: boolean;
  archivedAt?: string;
  metadata?: { activePath?: string[] };
  messages: Message[];
}
interface Message {
  id: string;
  metadata?: {
    optimisticId?: string;
    steering?: boolean;
    steeringState?: string;
    threadNotice?: boolean;
    personal?: unknown;
  };
  threadId?: string;
  parentId?: string | null;
  message: { role: string; parts: { type: string; text?: string }[] };
}
interface Status {
  id: string;
  busy: boolean;
  state: string;
  reply?: { messageId: string; text: string } | null;
}

function originOf(env: Environment) {
  const raw = env["ALMA_API_URL"] ?? "http://localhost:23001";
  if (
    !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/?$/i.test(raw) ||
    !URL.canParse(raw)
  )
    throw new FriendsError({
      code: "invalid",
      message: "ALMA_API_URL must be a loopback HTTP origin, e.g. http://localhost:23001.",
    });
  return new URL(raw).origin;
}

function matches(s: AlmaSession, t: Thread) {
  return (
    t?.id === s.thread &&
    t.model === nativeModel(s) &&
    t.workspaceId === s.workspace &&
    !t.archived &&
    !t.archivedAt
  );
}
function verified(s: AlmaSession, t: Thread) {
  if (!matches(s, t) || t.tools !== null)
    throw conflict("Alma thread, model, workspace or read-only tools changed.");
}
export function almaClient(env: Environment) {
  const origin = originOf(env);
  const binary = findExecutable(env, runtimeName.alma);
  if (!binary) throw unavailable();

  async function api<T>(path: string, method = "GET", data?: unknown): Promise<T> {
    try {
      const result = await fetch(origin + "/api" + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        ...(data === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
      });
      if (!result.ok) throw unavailable();
      return (await result.json()) as T;
    } catch {
      throw unavailable();
    }
  }

  async function providers(): Promise<ProviderInfo[]> {
    const response = await api<{ data: Model[] } | Model[]>("/models");
    const models = Array.isArray(response) ? response : response?.data;
    if (!Array.isArray(models)) throw unavailable();
    const catalog = new Map<string, ProviderInfo & { models: ProviderModel[] }>();
    for (const m of models) {
      if (
        !isId(m?.providerId) ||
        typeof m.providerType !== "string" ||
        !m.providerType ||
        m.providerType.toLowerCase() === "acp" ||
        typeof m.id !== "string" ||
        !m.id ||
        /[\s\p{Cc}]/u.test(m.id)
      )
        continue;
      const provider = catalog.get(m.providerId) ?? {
        id: m.providerId,
        label: typeof m.providerName === "string" ? m.providerName : m.providerId,
        status: "ready",
        enabled: true,
        models: [] as ProviderModel[],
      };
      provider.models.push({
        id: m.id,
        label: typeof m.name === "string" ? m.name : m.id,
        isDefault: false,
        aliases: [],
      });
      catalog.set(m.providerId, provider);
    }
    return [...catalog.values()];
  }
  async function workspace(cwd: string) {
    const projects = await api<Workspace[]>("/workspaces");
    if (!Array.isArray(projects)) throw unavailable();
    const real = realpathSync(cwd);
    const matched = projects.filter((p) => {
      if (
        !isId(p?.id) ||
        p.remoteHostId != null ||
        p.archivedAt ||
        typeof p.path !== "string" ||
        !isAbsolute(p.path)
      )
        return false;
      try {
        return realpathSync(p.path) === real;
      } catch {
        return false;
      }
    });
    if (matched.length !== 1)
      throw conflict("Register the current directory as exactly one local project in Alma.");
    return matched[0]!.id;
  }
  async function checkModel(model: string) {
    if (!(await providers()).some((p) => p.models.some((m) => p.id + "/" + m.id === model)))
      throw conflict("The selected Alma model is missing or cannot use read-only tools.");
  }
  async function host() {
    const info = await api<{ version: string; deviceId: string; status: string }>("/health");
    const version =
      typeof info?.version === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(info.version) : null;
    if (info?.status !== "ok" || !isId(info.deviceId) || !version) throw unavailable();
    if (
      Number(version[1]) === 0 &&
      (Number(version[2]) < 4 || (Number(version[2]) === 4 && Number(version[3]) < 3220))
    )
      throw new FriendsError({
        code: "invalid",
        message: "Read-only turns require Alma 0.4.3220 or newer.",
      });
    return "alma:" + origin + "/" + info.deviceId;
  }
  return {
    host,
    providers,
    workspace,
    checkModel,
    async create(s: AlmaSession) {
      const title = s.title + " · " + s.agent;
      const t = await api<Thread>("/threads", "POST", {
        title,
        model: nativeModel(s),
        workspaceId: s.workspace,
      });
      if (!isId(t?.id) || t.title !== title || !matches({ ...s, thread: t.id }, t))
        throw conflict("Cannot verify the newly created Alma thread.");
      return t.id;
    },
    async preflight(s: AlmaSession) {
      // An explicit environment prevents inherited thread ids, turn tokens
      // and proxy settings from attaching this request to another session.
      let info: Thread;
      try {
        const child = Bun.spawn([binary, "thread", "info", s.thread!, "--json"], {
          env: { PATH: env["PATH"], HOME: env["HOME"], ALMA_API_URL: origin },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          timeout: 5000,
        });
        const output = await child.stdout.text();
        if ((await child.exited) !== 0) throw unavailable();
        info = JSON.parse(output);
      } catch {
        throw unavailable();
      }
      verified(s, info);
    },
    async messages(s: AlmaSession) {
      const t = await api<Thread>(endpoint(s));
      verified(s, t);
      const path = t.metadata?.activePath ?? [];
      if (
        !Array.isArray(path) ||
        !Array.isArray(t.messages) ||
        path.length !== t.messages.length ||
        new Set(path).size !== path.length ||
        t.messages.some(
          (m, i) =>
            !isId(m?.id) ||
            (m.threadId !== undefined && m.threadId !== s.thread) ||
            (m.parentId !== undefined && m.parentId !== (path[i - 1] ?? null)) ||
            m.metadata?.threadNotice ||
            m.metadata?.personal ||
            m.metadata?.steering ||
            m.metadata?.steeringState ||
            m.id !== path[i] ||
            !Array.isArray(m.message?.parts) ||
            m.message.parts.some(
              (p) =>
                typeof p?.type !== "string" || (p.type === "text" && typeof p.text !== "string"),
            ),
        )
      )
        throw conflict("Cannot verify Alma's active message path.");
      return t.messages.map((m) => ({
        id: m.id,
        role: m.message.role,
        receipt: m.metadata?.optimisticId,
        parts: m.message.parts,
        text: m.message.parts
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join(""),
      }));
    },
    async status(s: AlmaSession) {
      const result = await api<Status>(endpoint(s) + "/run-status?reply=1");
      if (
        result?.id !== s.thread ||
        typeof result.busy !== "boolean" ||
        !["running", "done", "stopped", "error", "idle"].includes(result.state) ||
        result.busy !== (result.state === "running")
      )
        throw unavailable();
      return result;
    },
    // CLI thread send and POST /send do not forward the native readOnly
    // option. Use the composer's explicit per-turn controls and receipt.
    async send(s: AlmaSession, text: string) {
      const optimisticId = s.deliveries.at(-1);
      const socket = new WebSocket(origin.replace("http:", "ws:") + "/ws/threads");
      try {
        return await new Promise<string | null>((resolve) => {
          const finish = (id: string | null = null) => {
            clearTimeout(timer);
            resolve(id);
          };
          const timer = setTimeout(() => finish(), 5000);
          socket.addEventListener("close", () => finish());
          socket.addEventListener("error", () => finish());
          socket.addEventListener("open", () =>
            socket.send(
              JSON.stringify({
                type: "generate_response",
                data: {
                  threadId: s.thread,
                  model: nativeModel(s),
                  readOnly: true,
                  tools,
                  enabledMCPServerIds: [],
                  userMessage: { role: "user", parts: [{ type: "text", text }] },
                  userMessageMetadata: { optimisticId },
                },
              }),
            ),
          );
          socket.addEventListener("message", (event) => {
            try {
              const { type, data } = JSON.parse(String(event.data));
              if (data?.threadId !== s.thread) return;
              if (
                type === "message_added" &&
                data.metadata?.optimisticId === optimisticId &&
                isId(data.id)
              )
                finish(data.id);
              if (type === "generation_error") finish();
            } catch {
              finish();
            }
          });
        });
      } finally {
        socket.close();
      }
    },
  };
}
