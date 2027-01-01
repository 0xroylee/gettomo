import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { paseoCodexEditMode } from "../../packages/core/src/index.ts";

const modes = new Map([
  ["codex", paseoCodexEditMode.full],
  ["claude", "bypassPermissions"],
]);

// Only the wire operations used by the built CLI. Sessions outlive each CLI process.
export function paseoDaemon(
  home: string,
  reply?:
    | string
    | ((
        prompt: string,
        cwd: string,
        editable: boolean,
        agentId: string,
        followup: boolean,
        options: unknown,
      ) => string),
) {
  const inspections: string[] = [];
  const modeDirectories: string[] = [];
  const calls: {
    id: string;
    provider: string;
    model: string;
    cwd: string;
    prompt: string;
    clientMessageId: string;
    modeId?: string;
    labels: Record<string, string>;
    reply?: string;
    waiting?: boolean;
    stopped?: boolean;
    failed?: boolean;
  }[] = [];
  // Hold the second write until the test has interrupted the active session.
  const gate = Promise.withResolvers<void>();
  let delayed: Promise<void> | undefined;
  const provider = "codex";
  const model = "test-model";
  const serverId = "paseo-fixture";
  const timestamp = new Date().toISOString();
  function snapshot(call: (typeof calls)[number]) {
    const turnId = "turn-" + call.id;
    const active = !call.reply && !call.stopped && !call.failed;
    const permission = active && call.prompt.includes("PERMISSION");
    const agent = {
      id: call.id,
      cwd: call.cwd,
      labels: call.labels,
      provider: call.provider,
      model: call.model,
      title: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastUserMessageAt: timestamp,
      status: active ? "running" : "idle",
      activeTurn: active ? { turnId, startedAt: timestamp } : null,
      capabilities: {
        supportsStreaming: false,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      availableModes: [],
      currentModeId: call.modeId ?? null,
      persistence: null,
      pendingPermissions: permission
        ? [{ id: "permission", name: "edit", provider: call.provider, kind: "tool" }]
        : [],
    };
    return { agent, turnId, active, permission };
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, listener) {
      return listener.upgrade(req) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      message(ws, data) {
        const frame = JSON.parse(data.toString());
        if (frame.type === "ping") {
          ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        const m = frame.message ?? frame;

        const { requestId, agentId } = m;
        function send(type: string, body: object) {
          ws.send(
            JSON.stringify({ type: "session", message: { type, payload: { requestId, ...body } } }),
          );
        }
        if (m.type === "hello")
          return send("status", {
            status: "server_info",
            serverId,
            features: {
              connectedHosts: true,
              creationLifecycle: true,
              wholeTurnTimeline: true,
              nonAgentMessageQueue: true,
            },
          });
        if (m.type === "list_provider_modes_request") {
          modeDirectories.push(m.cwd);
          const id = modes.get(m.provider);
          return send("list_provider_modes_response", {
            provider: m.provider,
            modes: id ? [{ id, label: id, isUnattended: true }] : [],
            fetchedAt: timestamp,
            error: null,
          });
        }
        if (m.type === "get_providers_snapshot_request")
          return send("get_providers_snapshot_response", {
            entries: [
              {
                provider,
                enabled: true,
                status: "ready",
                models: [{ provider, id: model, label: "Test" }],
              },
            ],
            cwd: home,
            generatedAt: timestamp,
          });
        if (m.type === "fetch_agents_request")
          return send("fetch_agents_response", {
            entries: calls.map((call) => ({ agent: snapshot(call).agent, project: null })),
            pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
          });
        if (m.type === "hosts.list.request")
          return send("hosts.list.response", {
            directory: { self: { serverId, label: "fixture" }, hosts: [] },
          });
        if (m.type === "agent.create.request") {
          const prompt = m.initialPrompt;
          if (
            m.labels?.["gettomo.edit"] === "true" &&
            !m.config.cwd.startsWith(join(home, "worktrees") + "/")
          )
            throw Error("Builder outside test home");
          const tree = /Review candidate ([a-f0-9]{40,64})/.exec(prompt)?.[1];
          const answer =
            typeof reply === "function"
              ? reply(
                  prompt,
                  m.config.cwd,
                  m.labels?.["gettomo.edit"] === "true",
                  agentId,
                  false,
                  m.config,
                )
              : reply;
          calls.push({
            id: agentId,
            provider: m.config.provider,
            model: m.config.model,
            cwd: m.config.cwd,
            prompt,
            labels: m.labels ?? {},
            clientMessageId: m.clientMessageId,
            modeId: m.config.modeId,
            ...(answer ? { reply: answer } : tree ? { reply: "PASS " + tree } : {}),
          });
        }
        const call = calls.find((c) => c.id === agentId);
        if (m.type === "fetch_agent_request") {
          inspections.push(agentId);
          return send("fetch_agent_response", {
            agent: call ? snapshot(call).agent : null,
            error: null,
          });
        }
        if (!call) throw Error("Unexpected Paseo request " + JSON.stringify(m));
        if (m.type === "send_agent_message_request" && typeof reply === "function") {
          const { text, ...options } = m;
          call.prompt = text;
          call.clientMessageId = m.messageId;
          call.reply = reply(
            m.text,
            call.cwd,
            call.labels["gettomo.edit"] === "true",
            agentId,
            true,
            options,
          );
          return send("send_agent_message_response", {
            agentId,
            accepted: true,
            messageId: m.messageId,
            error: null,
          });
        }
        if (m.type === "refresh_agent_request") {
          call.stopped = true;
          return send("status", { status: "agent_refreshed", agentId });
        }
        const { agent, turnId, active, permission } = snapshot(call);
        switch (m.type) {
          case "agent.create.request":
            return send("agent.create.response", { agent, error: null });
          case "wait_for_finish_request":
            if (active && !permission && call.labels["gettomo.edit"] === "true") {
              writeFileSync(join(call.cwd, "a.txt"), "WRITE early");
              delayed = gate.promise.then(() => {
                if (!call.stopped) writeFileSync(join(call.cwd, "late.txt"), "still writing");
              });
              call.waiting = true;
              return;
            }
            return send("wait_for_finish_response", {
              status: call.failed ? "error" : permission ? "permission" : "idle",
              final: agent,
              lastMessage: call.reply ?? null,
              error: call.failed ? "private failure" : null,
            });
          case "fetch_agent_timeline_request": {
            const items = [
              { type: "user_message", clientMessageId: call.clientMessageId, text: call.prompt },
              ...(call.reply ? [{ type: "assistant_message", text: call.reply }] : []),
            ];
            return send("fetch_agent_timeline_response", {
              agentId,
              agent,
              error: null,
              direction: "tail",
              projection: "projected",
              epoch: "1",
              reset: false,
              staleCursor: false,
              gap: false,
              window: { minSeq: 1, maxSeq: items.length, nextSeq: items.length + 1 },
              startCursor: null,
              endCursor: null,
              hasOlder: false,
              hasNewer: false,
              entries: items.map((item, i) => ({
                provider: call.provider,
                item,
                turnId,
                timestamp,
                seqStart: i + 1,
                seqEnd: i + 1,
                sourceSeqRanges: [],
                collapsed: [],
              })),
            });
          }
          default:
            throw Error("Unexpected Paseo request " + m.type);
        }
      },
    },
  });
  return {
    server,
    calls,
    inspections,
    modeDirectories,
    GETTOMO_PASEO_URL: "ws://127.0.0.1:" + server.port + "/ws",
    releaseLateWrite() {
      gate.resolve();
      return delayed;
    },
    allow() {
      const builder = calls[0]!;
      writeFileSync(join(builder.cwd, "a.txt"), "WRITE fixed\n");
      builder.reply = "fixed";
    },
  };
}
