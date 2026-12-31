import { Database } from "bun:sqlite";
import { beforeAll, expect, test } from "bun:test";
import { readFileSync, statSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeName } from "../../packages/core/src/index.ts";
import { bin, buildCli } from "./cli-sandbox.ts";

beforeAll(buildCli);

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tomo alma-")));
  writeFileSync(
    join(dir, "alma"),
    `#!${process.execPath}
const [verb, sub, id, flag] = process.argv.slice(2);
if (verb !== "thread" || sub !== "info" || id !== "thread1" || flag !== "--json" || process.argv.length !== 6 ||
 process.env.ALMA_THREAD_ID || process.env.ALMA_MESSAGE_ID || process.env.ALMA_TURN_FILE) process.exit(3);
const response = await fetch(process.env.ALMA_API_URL + "/api/threads/"+id+"?tail=1");
const {messages,...meta} = await response.json();
console.log(JSON.stringify(meta));
`,
    { mode: 0o700 },
  );
  const messages: {
    id: string;
    metadata?: { optimisticId?: string; steering: boolean };
    message: { role: string; parts: { type: string; text: string }[] };
  }[] = [];
  const thread = {
    id: "thread1",
    model: "provider:test/model",
    workspaceId: "project",
    tools: null as string[] | null,
    messages,
  };
  const state = {
    deviceId: "device",
    switchDevice: false,
    remote: false,
    ambiguous: false,
    loseCreate: false,
    version: "0.4.3220",
    creates: 0,
    sends: 0,
    busy: false,
    hold: false,
    steered: false,
    lost: false,
    wrongAck: false,
    workspace: dir,
    reply: null as { messageId: string; text: string } | null,
  };
  function append(role: string, text: string, optimisticId?: string) {
    const id = "message" + messages.length;
    messages.push({
      id,
      ...(optimisticId ? { metadata: { optimisticId, steering: state.steered } } : {}),
      message: { role, parts: [{ type: "text", text }] },
    });
    return id;
  }
  function finish(text: string) {
    state.busy = false;
    state.reply = { messageId: append("assistant", text), text };
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    websocket: {
      message(ws, raw) {
        const { type, data } = JSON.parse(String(raw));
        state.sends++;
        if (
          type !== "generate_response" ||
          data.threadId !== thread.id ||
          data.model !== thread.model ||
          data.readOnly !== true ||
          data.tools.toSorted().join(",") !== "Glob,Grep,Read" ||
          data.enabledMCPServerIds.length !== 0
        )
          return ws.close();
        const id = append(
          "user",
          data.userMessage.parts[0].text,
          data.userMessageMetadata.optimisticId,
        );
        state.busy = true;
        state.reply = null;
        if (!state.hold) finish("answer " + state.sends);
        if (state.lost) ws.close();
        else
          ws.send(
            JSON.stringify({
              type: "message_added",
              data: {
                threadId: thread.id,
                id: state.wrongAck ? "different" : id,
                metadata: data.userMessageMetadata,
              },
            }),
          );
      },
    },
    async fetch(request, listener) {
      const path = new URL(request.url).pathname;
      const json = Response.json;
      switch (request.method + " " + path) {
        case "GET /ws/threads":
          if (listener.upgrade(request)) return;
          return new Response(null, { status: 400 });
        case "GET /api/health":
          return json({ status: "ok", deviceId: state.deviceId, version: state.version });
        case "GET /api/models":
          return json({
            data: [
              {
                providerId: "provider",
                providerType: "openai",
                providerName: "Provider",
                id: "test/model",
              },
              { providerId: "unsafe", providerType: "acp", providerName: "Unsafe", id: "shell" },
            ],
          });
        case "GET /api/workspaces":
          return json([
            { id: "project", path: state.workspace, remoteHostId: state.remote ? "other" : null },
            ...(state.ambiguous ? [{ id: "second", path: dir }] : []),
          ]);
        case "POST /api/threads": {
          state.creates++;
          if (state.loseCreate) return new Response("secret provider logs", { status: 502 });
          const data = (await request.json()) as {
            title: string;
            workspaceId: string;
            model: string;
          };
          if (data.workspaceId !== thread.workspaceId || data.model !== thread.model)
            return new Response(null, { status: 400 });
          return json({ ...thread, title: data.title });
        }
        case "GET /api/threads/thread1":
          if (state.switchDevice) state.deviceId = "replacement";
          return json({ ...thread, metadata: { activePath: messages.map((m) => m.id) } });
        case "GET /api/threads/thread1/run-status":
          return json({
            id: thread.id,
            busy: state.busy,
            state: state.busy ? "running" : state.reply ? "done" : "idle",
            reply: state.reply,
          });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  async function run(
    args: string[],
    ok: boolean | "concurrent" = true,
    url = server.url.origin,
    cwd = dir,
  ) {
    const p = Bun.spawn([bin, ...args, "--json"], {
      cwd,
      env: {
        HOME: dir,
        PATH: dir + ":" + process.env["PATH"],
        GETTOMO_HOME: join(dir, "home"),
        ALMA_API_URL: url,
        ALMA_THREAD_ID: "outside",
        ALMA_MESSAGE_ID: "outside",
        ALMA_TURN_FILE: "outside",
      },
      stderr: "pipe",
      stdout: "pipe",
      timeout: 10000,
    });
    const [code, out, err] = await Promise.all([p.exited, p.stdout.text(), p.stderr.text()]);
    if (ok === "concurrent") expect([0, 5]).toContain(code);
    else expect(code === 0, JSON.stringify({ args, code, out, err })).toBe(ok);
    expect(out + err).not.toContain("secret provider logs");
    return JSON.parse(out);
  }
  return {
    run,
    state,
    thread,
    append,
    finish,
    dir,
    setup: () =>
      run(["setup", "--yes", "--runtime", runtimeName.alma, "--model", "provider/test/model"]),
    [Symbol.dispose]() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("Alma setup, models, collect after restart, discovery and follow-up stay on one managed thread", async () => {
  using s = fixture();
  await s.setup();
  expect(await s.run(["models"])).toMatchObject([
    { id: "provider", models: [{ id: "test/model" }] },
  ]);
  s.state.hold = true;
  const ask = ["ask", "max", "private prompt", "--request-id", "one", "--no-wait"];
  const first = await s.run(ask);
  expect(s.thread.messages[0]?.message.parts[0]?.text).toContain("private prompt");
  expect((await s.run(ask)).task.id).toBe(first.task.id);
  s.finish("first answer");
  expect((await s.run(["resume", "1"])).task.result).toBe("first answer");
  expect((await s.run(["sessions", "--live"]))[0]).toMatchObject({
    agentId: first.task.agentId,
    status: "idle",
  });
  s.state.hold = false;
  expect((await s.run(["resume", "1", "more"])).task).toMatchObject({
    agentId: first.task.agentId,
    result: "answer 2",
  });
  expect(s.state).toMatchObject({ creates: 1, sends: 2 });
});

test("Alma refuses edits, unknown or remote projects, old versions and nonlocal endpoints before dispatch", async () => {
  using s = fixture();
  await s.setup();
  await s.run(["ask", "max", "change", "--edit"], false);
  for (const url of [
    "https://example.org",
    "http://user:secret@localhost:23001",
    "http://localhost:23001/api",
  ]) {
    expect((await s.run(["models"], false, url)).error.code).toBe("invalid");
  }
  s.state.version = "0.4.3219";
  await s.run(["ask", "max", "old"], false);
  s.state.version = "0.4.3220";
  s.state.remote = true;
  await s.run(["ask", "max", "remote"], false);
  s.state.remote = false;
  s.state.ambiguous = true;
  await s.run(["ask", "max", "two"], false);
  s.state.ambiguous = false;
  s.state.workspace = join(s.dir, "home");
  await s.run(["ask", "max", "missing"], false);
  expect(s.state).toMatchObject({ creates: 0, sends: 0 });
});

test("Alma refuses follow-ups on host, workspace, model, tool, busy or active path drift", async () => {
  using s = fixture();
  await s.setup();
  await s.run(["ask", "max", "first"]);
  const attempt = (reason: string) => s.run(["resume", "1", reason], false);
  s.state.deviceId = "replacement";
  await attempt("another host");
  s.state.deviceId = "device";
  s.state.workspace = join(s.dir, "home");
  await attempt("wrong project");
  s.state.workspace = s.dir;
  s.thread.model = "provider:changed";
  await attempt("wrong model");
  s.thread.model = "provider:test/model";
  s.thread.tools = ["Bash"];
  await attempt("unsafe");
  s.thread.tools = null;
  s.state.busy = true;
  await attempt("busy");
  s.state.busy = false;
  s.thread.messages[1]!.message.parts[0]!.text = "changed answer";
  await attempt("changed history");
  s.thread.messages[1]!.message.parts[0]!.text = "answer 1";
  s.append("user", "another writer");
  s.finish("external");
  await attempt("newer answer");
  expect(s.state).toMatchObject({ creates: 1, sends: 1 });
});

test("Alma reconciles a lost acknowledgement against the stored user receipt without a second send", async () => {
  using s = fixture();
  await s.setup();
  s.state.lost = true;
  const ask = ["ask", "max", "first", "--request-id", "lost"];
  expect((await s.run(ask)).task.result).toBe("answer 1");
  expect((await s.run(ask)).task.result).toBe("answer 1");
  expect((await s.run(["resume", "1", "more"])).task.result).toBe("answer 2");
  expect(s.state).toMatchObject({ creates: 1, sends: 2 });
});

test("Alma never retries ambiguous creation or accepts a steered turn", async () => {
  using s = fixture();
  await s.setup();
  const ask = ["ask", "max", "first", "--request-id", "lost"];
  s.state.loseCreate = true;
  await s.run(ask, false);
  s.state.loseCreate = false;
  await s.run(ask, false);
  expect(s.state).toMatchObject({ creates: 1, sends: 0 });
  s.state.steered = true;
  await s.run(["ask", "max", "second"], false);
  expect(s.state).toMatchObject({ creates: 2, sends: 1 });
});

test("Alma refuses a reply with mismatched native message identity", async () => {
  using s = fixture();
  await s.setup();
  await s.run(["ask", "max", "first", "--no-wait"]);
  s.state.reply!.messageId = "foreign";
  await s.run(["resume", "1"], false);
  s.state.reply!.messageId = "message1";
  s.thread.messages[0]!.metadata!.optimisticId = "another-receipt";
  await s.run(["resume", "1"], false);
  expect(s.state.sends).toBe(1);
});

test("Alma refuses a host switch during preflight, before opening the send socket", async () => {
  using s = fixture();
  await s.setup();
  s.state.switchDevice = true;
  await s.run(["ask", "max", "secret"], false);
  expect(s.state.sends).toBe(0);
});

test("Alma refuses a damaged binding without changing the database or exposing its contents", async () => {
  using s = fixture();
  await s.setup();
  await s.run(["ask", "max", "sensitive data"]);
  const path = join(s.dir, "home", "alma.db");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(path).includes("sensitive data")).toBe(false);
  const db = new Database(path);
  db.run("UPDATE sessions SET body='secret provider logs'");
  db.close();
  const corrupted = readFileSync(path);
  await s.run(["resume", "1", "more"], false);
  expect(readFileSync(path).equals(corrupted)).toBe(true);
  expect(s.state.sends).toBe(1);
});

test("concurrent Alma retries dispatch once and a wait timeout remains collectible", async () => {
  using s = fixture();
  await s.setup();
  s.state.hold = true;
  const ask = ["ask", "max", "first", "--request-id", "race", "--timeout", "0.1"];
  const outcomes = await Promise.all(Array.from({ length: 4 }, () => s.run(ask, "concurrent")));
  expect(outcomes.some((r) => r.task?.status === "running")).toBe(true);
  s.finish("finished later");
  expect((await s.run(["resume", "1"])).task.result).toBe("finished later");
  expect(s.state).toMatchObject({ creates: 1, sends: 1 });
});

test("Alma never substitutes another native prompt for an explicit acknowledgement", async () => {
  using s = fixture();
  await s.setup();
  s.state.wrongAck = true;
  await s.run(["ask", "max", "first"], false);
  await s.run(["resume", "1"], false);
  expect(s.state.sends).toBe(1);
});
