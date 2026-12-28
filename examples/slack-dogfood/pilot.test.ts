import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runStatus, runtime } from "@gettomo/sdk";
import { LogLevel } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { CaseBook, command, Lab, type Post, wire as payload, rating } from "./lab.ts";
import { listen } from "./loopback-listener.ts";
import { openDm, receive } from "./slack.ts";
import { investigators, member } from "./team.ts";

const fixtureType = {
  edit: "message_changed",
  channel: "channel",
  permission: "permission",
  hello: "hello",
  event: "events_api",
  interactive: "interactive",
} as const;
const goal = "Check the SDK imports in docs/slack.md against the public package.";
const answer =
  "The guide imports space and bot, which SDK 0.3.0 no longer exports. Create a GetTomo client, then pass the agent returned by tomo.agents.create() to createSlackHandler.";
const fixtures: string[] = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "slack-pilot-")));
  fixtures.push(cwd);
  const scenario = join(cwd, "runtime.json");
  const setup = (faults: Record<string, string> = {}, final = answer) =>
    writeFileSync(
      scenario,
      JSON.stringify({
        faults,
        replies: [
          { match: "## Final report", text: final },
          {
            match: goal,
            text: [
              "Plan only",
              "```friends-assignments",
              JSON.stringify({
                synthesize: true,
                assignments: [
                  { member: member.max, instructions: "Compare exports" },
                  { member: member.luna, instructions: "Reproduce import" },
                ],
              }),
              "```",
            ].join("\n"),
          },
          { match: "Compare exports", text: "Old factories removed." },
          { match: "Reproduce import", text: "Import failed." },
        ],
      }),
    );
  setup();
  const config = {
    cwd,
    home: join(cwd, "home"),
    hostId: "scripted-host",
    runtime: runtime.scripted,
    model: "codex/gpt-6.2-sol",
    env: { HOME: cwd, PATH: process.env["PATH"], GETTOMO_SCRIPTED_SCENARIO: scenario },
  };
  return { config, setup };
}
test("published SDK recovers a lost run ID and synthesizes once", async () => {
  const { config } = fixture();
  const key = "slack:T1:D1:1700000000.000001";
  const first = await investigators(config).start(goal, key);
  const fresh = investigators(config);
  const replay = await fresh.start(goal, key);
  expect(replay.id).toBe(first.id);
  const result = await fresh.resume(replay.id);
  expect(result.status).toBe(runStatus.completed);
  expect(result.result).toBe(answer);
  expect(result.tasks.map((t) => t.agent).toSorted()).toEqual([
    member.alex,
    member.alex,
    member.luna,
    member.max,
  ]);
  expect((await fresh.get(first.id)).tasks).toEqual(result.tasks);
});

const owner = { workspace: "T1", app: "A1", bot: "U2", user: "U1", channel: "D1" };
const message = {
  type: payload.message,
  channel_type: payload.dm,
  channel: owner.channel,
  user: owner.user,
  ts: "1700000000.000001",
  text: "investigate " + goal,
};
const incoming = {
  type: payload.event,
  team_id: owner.workspace,
  api_app_id: owner.app,
  event: message,
};
function slack() {
  const sent: Post[] = [];
  return {
    sent,
    async post(post: Post) {
      sent.push(post);
      return "1700000000.000002";
    },
  };
}
test("only a verified owner investigation yields a single final reply under its root", async () => {
  const { config } = fixture();
  const wire = slack();
  const lab = new Lab(config, owner, wire);
  try {
    for (const other of [
      { user: "other" },
      { user: owner.bot },
      { bot_id: "B1" },
      { thread_ts: message.ts },
      { subtype: fixtureType.edit },
      { channel: "C1" },
      { channel_type: fixtureType.channel },
      { text: "hello" },
    ]) {
      expect(lab.accept({ ...incoming, event: { ...message, ...other } })).toBeNull();
    }
    for (const other of [{ is_ext_shared_channel: true }, { team_id: "T2" }, { api_app_id: "A2" }])
      expect(lab.accept({ ...incoming, ...other })).toBeNull();
    expect(lab.accept(incoming)).toBe("DOG-001");
    await lab.tick();
    expect(wire.sent).toHaveLength(0);
    await lab.tick();
    expect(wire.sent).toHaveLength(1);
    expect(wire.sent[0]).toMatchObject({ channel: owner.channel, thread_ts: message.ts });
    expect(JSON.stringify(wire.sent)).toContain(answer);
    expect(JSON.stringify(wire.sent)).not.toContain("Plan only");
  } finally {
    lab.close();
  }
});

test("Slack replies hide local roots before truncation and preserve useful references", async () => {
  const { config, setup } = fixture();
  config.cwd = join(config.cwd, "Project [a+b]");
  mkdirSync(config.cwd);
  const url = "https://example.org/home/manual?version=2";
  const source = "packages/core/src/runs.ts:84";
  const raw = [
    `[source](${config.cwd}/${source})`,
    `${encodeURI(config.cwd)}/docs/architecture.md:8:1`,
    `${config.cwd}-other/README.md`,
    pathToFileURL(join(config.cwd, "docs/sdk.md")).href + "#L25",
    config.home + "/pilot.db",
    config.env.HOME + "/notes.md",
    `Checkout: ${config.cwd}.`,
    "See /Users/another-user/some-project/config.txt and /tmp/build-log.txt",
    "GET /api/reviews and ./home/manual",
    url,
    "docs/quick-start.md",
    "x".repeat(1250) + " " + config.cwd + "/private.ts",
    "x".repeat(1800),
  ].join("\n");
  setup({}, raw);
  const transport = slack();
  const lab = new Lab(config, owner, transport);
  try {
    lab.accept(incoming);
    await lab.tick();
    await lab.tick();
    expect(transport.sent).toHaveLength(1);
    const text = transport.sent[0]!.blocks[0].text.text;
    expect(text).toContain(`[source](./${source})`);
    expect(text).toContain("./docs/architecture.md:8:1");
    expect(text).toContain("sdk.md:25");
    expect(text).toContain("[pilot]/pilot.db");
    expect(text).toContain("~/notes.md");
    expect(text).toContain("Checkout: [project].");
    expect(text).not.toContain("another-user");
    expect(text).not.toContain("/tmp/build-log");
    expect(text).toContain("GET /api/reviews and ./home/manual");
    expect(text).not.toContain(".-other");
    expect(text).toContain(url);
    expect(text).toContain("docs/quick-start.md");
    expect(text).toContain("see full run locally");
    expect(JSON.stringify(transport.sent)).not.toContain(config.env.HOME);
    expect(text).not.toContain("file://");
    expect(text).not.toContain("Project%20");
    expect((await investigators(config).get(1)).result).toContain(config.cwd);
  } finally {
    lab.close();
  }
});

test("restart before collection and after a lost Slack acknowledgement preserves one case and one post", async () => {
  const { config } = fixture();
  const wire = slack();
  const again = () => new Lab(config, owner, wire);
  const first = again();
  try {
    first.accept(incoming);
    await first.tick();
  } finally {
    first.close();
  }
  const lost = new Lab(config, owner, {
    async post(post) {
      await wire.post(post);
      throw new Error("lost receipt");
    },
  });
  try {
    expect(lost.accept(incoming)).toBe("DOG-001");
    await expect(lost.tick()).rejects.toThrow();
  } finally {
    lost.close();
  }
  const recovered = again();
  try {
    expect(recovered.accept(incoming)).toBe("DOG-001");
    await recovered.tick();
    expect(wire.sent).toHaveLength(1);
    const record = recovered.inspect("DOG-001");
    expect(record).toMatchObject({
      duplicates: 2,
      run_id: 1,
      state: runStatus.completed,
      posted: null,
    });
    expect(record?.tasks).toHaveLength(4);
    expect(JSON.stringify(record)).not.toContain(goal);
    expect(JSON.stringify(record)).not.toContain(answer);
    expect(() => new Lab(config, { ...owner, user: "UOTHER" }, wire)).toThrow("binding");
  } finally {
    recovered.close();
  }
});

test("only the owner can rate the delivered answer, once, including after readback", async () => {
  const { config } = fixture();
  const wire = slack();
  const lab = new Lab(config, owner, {
    async post(post) {
      await wire.post(post);
      throw new Error("lost");
    },
  });
  try {
    const id = lab.accept(incoming)!;
    await lab.tick();
    await expect(lab.tick()).rejects.toThrow();
    const post = wire.sent[0]!;
    const buttons = post.blocks.find((b) => b.type === payload.buttons);
    if (buttons?.type !== payload.buttons) throw new Error("No feedback controls");
    expect(buttons.elements.map((b) => b.text.text)).toEqual([
      "Resolved",
      "Needs follow-up",
      "Incorrect",
    ]);
    const ts = "1700000000.000002";
    const click = {
      type: payload.feedback,
      api_app_id: owner.app,
      team: { id: owner.workspace },
      user: { id: owner.user },
      channel: { id: owner.channel },
      message: { user: owner.bot, ts, thread_ts: message.ts },
      container: { message_ts: ts, channel_id: owner.channel },
      actions: [buttons.elements[0]],
    };
    expect(lab.feedback(click)).toBe(false);
    expect(await lab.reconcile(id, async () => null)).toBe(false);
    expect(await lab.reconcile(id, async () => ts)).toBe(true);
    for (const change of [
      { user: { id: "other" } },
      { channel: { id: "D2" } },
      { message: { ...click.message, ts: "1.000000" } },
      { team: { id: "other" } },
    ])
      expect(lab.feedback({ ...click, ...change })).toBe(false);
    expect(lab.feedback(click)).toBe(true);
    expect(lab.feedback({ ...click, actions: [buttons.elements[2]] })).toBe(false);
    expect(lab.inspect(id)?.feedback).toBe(rating.resolved);
  } finally {
    lab.close();
  }
});

test("a completed plan without delegation stays out of Slack", async () => {
  const { config } = fixture();
  writeFileSync(
    config.env.GETTOMO_SCRIPTED_SCENARIO,
    JSON.stringify({ replies: [{ match: goal, text: "Plan only" }] }),
  );
  const wire = slack();
  const lab = new Lab(config, owner, wire);
  try {
    const id = lab.accept(incoming)!;
    await lab.tick();
    await lab.tick();
    expect(wire.sent).toHaveLength(0);
    expect(lab.inspect(id)?.held).toBe(1);
  } finally {
    lab.close();
  }
});

test("a slow assignment resumes after a restart without repeating the plan or a worker", async () => {
  const { config, setup } = fixture();
  const transport = slack();
  const first = new Lab(config, owner, transport);
  setup({ awaitWorker: "timeout" });
  const id = first.accept(incoming)!;
  let started: number[];
  try {
    await first.tick();
    await first.tick();
    const pending = first.inspect(id)!;
    expect(pending).toMatchObject({ state: runStatus.running, held: 0, posted: null });
    started = pending.tasks.map((t: { id: number }) => t.id);
    expect(started).toHaveLength(3);
    expect(transport.sent).toHaveLength(0);
  } finally {
    first.close();
  }
  setup();
  const second = new Lab(config, owner, transport);
  try {
    expect(second.accept(incoming)).toBe(id);
    await second.tick();
    const final = second.inspect(id)!;
    expect(final).toMatchObject({ run_id: 1, state: runStatus.completed, duplicates: 1 });
    expect(final.tasks).toHaveLength(4);
    expect(final.tasks.map((t: { id: number }) => t.id)).toEqual(expect.arrayContaining(started));
    expect(transport.sent).toHaveLength(1);
  } finally {
    second.close();
  }
});

test("switching projects requires a separate pilot home, even with the same DM and folder name", async () => {
  const a = fixture();
  const b = fixture();
  for (const { config } of [a, b]) {
    config.cwd = join(config.cwd, "project");
    mkdirSync(config.cwd);
  }
  const wireA = slack();
  const wireB = slack();
  const first = new Lab(a.config, owner, wireA);
  try {
    first.accept(incoming);
    await first.tick();
    const wrongProject = { ...a.config, cwd: b.config.cwd };
    expect(() => new Lab(wrongProject, owner, wireB)).toThrow("binding");
    await expect(investigators(wrongProject).get(1)).rejects.toMatchObject({ code: "conflict" });
    const second = new Lab(b.config, owner, wireB);
    try {
      const other = "Independent result for the second checkout.";
      b.setup({}, other);
      expect(second.report().total).toBe(0);
      second.accept(incoming);
      await second.tick();
      await second.tick();
      expect(wireB.sent[0]?.blocks[0].text.text).toContain(other);
      expect(wireA.sent).toHaveLength(0);
      await first.tick();
      expect(wireA.sent[0]?.blocks[0].text.text).toContain(answer);
      expect(wireA.sent[0]?.blocks[0].text.text).not.toContain(other);
    } finally {
      second.close();
    }
  } finally {
    first.close();
  }
});

test("the daily report separates an interrupted run from delivered and rated work", async () => {
  const { config, setup } = fixture();
  const wire = slack();
  const lab = new Lab(config, owner, wire);
  try {
    setup({ awaitSynthesis: fixtureType.permission });
    const day = new Date().toISOString().slice(0, 10);
    const id = lab.accept(incoming)!;
    await lab.tick();
    await lab.tick();
    expect(lab.inspect(id)?.state).toBe(runStatus.needsAttention);
    expect(lab.report(day)).toMatchObject({ total: 1, held: 1, delivered: 0, interventions: 0 });
    expect(wire.sent).toHaveLength(0);
    setup();
    expect(lab.resume(id)).toBe(true);
    expect(lab.resume(id)).toBe(false);
    await lab.tick();
    expect(lab.report(day)).toMatchObject({
      total: 1,
      held: 0,
      delivered: 1,
      interventions: 1,
      unrated: 1,
    });
    expect(lab.report("2000-01-01").total).toBe(0);
    expect(lab.inspect(id)?.tasks).toHaveLength(4);
    expect(wire.sent).toHaveLength(1);
  } finally {
    lab.close();
  }
});

const ok = (fields: Record<string, unknown>) => Response.json({ ok: true, ...fields });
const until = async (check: () => boolean, timeoutMs = 2500) => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await Bun.sleep(25);
  }
  throw new Error("Missing Slack response");
};
function pilot(home: string, ...args: string[]) {
  return Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), ...args],
    { env: { DOGFOOD_HOME: home, PATH: process.env["PATH"] } },
  );
}
test("the case has committed when Slack ACK begins", () => {
  const { config } = fixture();
  const lab = new Lab(config, owner, slack());
  const reader = CaseBook.open(config.home);
  let committed = false;
  try {
    receive(lab, {
      body: incoming,
      async ack() {
        committed = reader.inspect("DOG-001")?.state === runStatus.queued;
      },
    });
    expect(committed).toBe(true);
  } finally {
    reader.close();
    lab.close();
  }
});
test("unknown stored states and ratings fail closed", async () => {
  const { config } = fixture();
  const wire = slack();
  const lab = new Lab(config, owner, wire);
  const db = new Database(join(config.home, "pilot.db"));
  try {
    lab.accept(incoming);
    db.run("UPDATE cases SET feedback='unknown'");
    expect(() => lab.report()).toThrow("rating");
    db.run("UPDATE cases SET feedback=NULL,state='unknown'");
    await expect(lab.tick()).rejects.toThrow("state");
    expect(wire.sent).toHaveLength(0);
  } finally {
    db.close();
    lab.close();
  }
});
test("the entry point requires a live opt-in before it opens Slack", () => {
  const result = pilot(fixture().config.home, command.listen);
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Slack disabled");
});

test("live startup names missing settings without printing secrets or opening a connection", () => {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), command.listen],
    { env: { DOGFOOD_LIVE: "1", SLACK_APP_TOKEN: "private-fixture", PATH: process.env["PATH"] } },
  );
  const output = result.stderr.toString();
  expect(result.exitCode).toBe(1);
  expect(output).toContain("SLACK_TEAM_ID");
  expect(output).toContain("SLACK_BOT_TOKEN");
  expect(output).toContain("DOGFOOD_HOST_ID");
  expect(output).not.toContain("SLACK_APP_TOKEN");
  expect(output).not.toContain("private-fixture");
});

test("the pilot manifest subscribes only to DMs and supports feedback", async () => {
  const manifest = Bun.YAML.parse(
    await Bun.file(join(import.meta.dir, "slack-manifest.yaml")).text(),
  );
  expect(manifest).toMatchObject({
    features: { app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
    settings: {
      socket_mode_enabled: true,
      interactivity: { is_enabled: true },
      event_subscriptions: { bot_events: ["message.im"] },
    },
  });
  expect(manifest).toHaveProperty("oauth_config.scopes", {
    bot: ["chat:write", "im:history", "im:write"],
  });
});

test("a rejected post can be manually retried, an ambiguous one needs unique paginated readback", async () => {
  const { config } = fixture();
  let attempts = 0;
  let duplicate = true;
  const sent = String(Math.floor(Date.now() / 1000) + 2) + ".123456";
  const reply = { user: owner.bot, ts: sent, thread_ts: message.ts, text: "DOG-001 · Run #1" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const method = new URL(req.url).pathname.split("/").at(-1);
      switch (method) {
        case "auth.test":
          return ok({ user_id: owner.bot, team_id: owner.workspace, bot_id: "B1" });
        case "conversations.open":
          return ok({ channel: { id: owner.channel } });
        case "chat.postMessage": {
          attempts++;
          if (attempts === 1)
            return new Response(null, { status: 429, headers: { "retry-after": "1" } });
          return ok({ channel: owner.channel });
        }
        case "conversations.replies": {
          const next = (await req.text()).includes("second-page");
          return next
            ? ok({ messages: [reply] })
            : ok({
                messages: duplicate ? [reply] : [],
                has_more: true,
                response_metadata: { next_cursor: "second-page" },
              });
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const web = new WebClient("test-only", {
      slackApiUrl: server.url.href,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
      logLevel: LogLevel.ERROR,
    });
    const { lab, reconcile } = await openDm(config, owner, web);
    try {
      const id = lab.accept(incoming)!;
      await lab.tick();
      await lab.tick();
      await lab.tick();
      expect(attempts).toBe(1);
      expect(lab.resume(id)).toBe(true);
      await expect(lab.tick()).rejects.toThrow();
      expect(lab.resume(id)).toBe(false);
      expect(await reconcile(id)).toBe(false);
      duplicate = false;
      expect(await reconcile(id)).toBe(true);
      expect(await reconcile(id)).toBe(false);
      expect(lab.inspect(id)).toMatchObject({
        posted: sent,
        delivered: Math.floor(Number(sent) * 1000),
        interventions: 2,
        run_id: 1,
      });
      await lab.tick();
      expect(attempts).toBe(2);
    } finally {
      lab.close();
    }
  } finally {
    server.stop(true);
  }
});

const crashAt = { before: "before", after: "after" } as const;
function socketFixture(
  config: ReturnType<typeof fixture>["config"],
  crash?: (typeof crashAt)[keyof typeof crashAt],
) {
  mkdirSync(config.home, { mode: 0o700 });
  const acks: string[] = [];
  const posts: Record<string, string>[] = [];
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  const delivered = "1700000001.000003";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, listener) {
      if (listener.upgrade(req)) return;
      const method = new URL(req.url).pathname.split("/").at(-1);
      switch (method) {
        case "auth.test":
          return ok({ user_id: owner.bot, team_id: owner.workspace, bot_id: "B1" });
        case "conversations.open":
          return ok({ channel: { id: owner.channel } });
        case "apps.connections.open":
          return ok({ url: "ws://127.0.0.1:" + listener.port + "/socket" });
        case "conversations.replies":
          return ok({
            messages: posts.map((post) => ({
              user: owner.bot,
              ts: delivered,
              thread_ts: post["thread_ts"],
              text: post["text"],
            })),
          });
        case "chat.postMessage": {
          const body = await req.text();
          attempts++;
          // Stop at the acceptance boundary. Never send the first receipt to the child.
          if (attempts === 1 && crash === crashAt.before) {
            await release.promise;
            return new Response(null, { status: 503 });
          }
          posts.push(
            body.startsWith("{") ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body)),
          );
          if (attempts === 1 && crash === crashAt.after) await release.promise;
          return ok({ channel: owner.channel, ts: delivered });
        }
        default:
          return Response.json({ ok: false, error: "unsupported" });
      }
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: fixtureType.hello }));
        ws.send(JSON.stringify({ type: fixtureType.event, envelope_id: "msg", payload: incoming }));
        ws.subscribe("feedback");
      },
      message(_, raw) {
        acks.push(JSON.parse(String(raw)).envelope_id);
      },
    },
  });
  const binding = { workspace: owner.workspace, app: owner.app, user: owner.user };
  return {
    server,
    acks,
    posts,
    delivered,
    binding,
    release: release.resolve,
    attempts: () => attempts,
    open: () => listen(config, binding, server.port!),
  };
}

for (const crash of Object.values(crashAt)) {
  test(`SIGKILL ${crash} Slack acceptance never replays a claimed reply`, async () => {
    const { config } = fixture();
    const mock = socketFixture(config, crash);
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", join(import.meta.dir, "loopback-listener.ts")],
      {
        env: config.env,
        stdin: new Blob([
          JSON.stringify({ config, binding: mock.binding, port: mock.server.port }),
        ]),
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    try {
      await until(
        () => (mock.attempts() > 0 && mock.acks.length > 0) || child.exitCode !== null,
        15000,
      );
      expect(mock.attempts()).toBe(1);
      const accepted = crash === crashAt.after;
      expect(mock.posts).toHaveLength(Number(accepted));
      child.kill("SIGKILL");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      mock.release();
      const book = CaseBook.open(config.home);
      const original = book.inspect("DOG-001");
      book.close();
      expect(original).toMatchObject({ run_id: 1, state: runStatus.completed, posted: null });
      expect(original?.attempted).toBeNumber();
      expect(original?.tasks).toHaveLength(4);
      const restarted = await mock.open();
      try {
        await until(() => mock.acks.length === 2);
        const { lab } = restarted;
        await lab.tick();
        expect(mock.attempts()).toBe(1);
        expect(lab.report()).toMatchObject({
          total: 1,
          redeliveries: 1,
          unconfirmed: 1,
          delivered: 0,
        });
        expect(lab.resume("DOG-001")).toBe(false);
        const web = new WebClient("test-only", {
          slackApiUrl: mock.server.url.href,
          retryConfig: { retries: 0 },
        });
        const readback = await openDm(config, mock.binding, web);
        try {
          expect(await readback.reconcile("DOG-001")).toBe(accepted);
          expect(await readback.reconcile("DOG-001")).toBe(false);
        } finally {
          readback.lab.close();
        }
        await lab.tick();
        expect(lab.report()).toMatchObject({
          delivered: Number(accepted),
          unconfirmed: Number(!accepted),
          interventions: Number(accepted),
        });
        expect(lab.inspect("DOG-001")).toMatchObject({
          run_id: 1,
          tasks: original?.tasks,
          posted: accepted ? mock.delivered : null,
        });
        expect(mock.attempts()).toBe(1);
      } finally {
        await restarted.close();
      }
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      await child.exited;
      mock.release();
      mock.server.stop(true);
    }
  });
}

test("Socket Mode persists before ACK and survives a listener restart with one rated Slack answer", async () => {
  const { config } = fixture();
  const { server, acks, posts, delivered, open } = socketFixture(config);
  try {
    const first = await open();
    try {
      await until(() => acks.length === 1);
      await expect(open()).rejects.toThrow();
      const book = CaseBook.open(config.home);
      try {
        expect(book.inspect("DOG-001")?.state).toBe(runStatus.queued);
      } finally {
        book.close();
      }
      await first.lab.tick();
      expect(posts).toHaveLength(0);
    } finally {
      await first.close();
    }
    const second = await open();
    try {
      await until(() => acks.length === 2);
      await second.lab.tick();
      expect(posts).toHaveLength(1);
      expect(posts[0]).toMatchObject({ channel: owner.channel, thread_ts: message.ts });
      const blocks: Post["blocks"] = JSON.parse(posts[0]!["blocks"]!);
      expect(blocks[0].text.text).toContain(answer);
      let action = blocks[1].elements[0];
      if (process.env["DOGFOOD_REPLAY"] === "browser") {
        const selection = join(config.cwd, "browser-selection");
        const browser = Bun.spawnSync(
          ["./node_modules/.bin/e2e", "run", "--config", "slack.config.ts"],
          {
            cwd: join(import.meta.dir, "../../e2e"),
            env: {
              HOME: process.env["HOME"],
              PATH: process.env["PATH"],
              E2E_TELEMETRY_DISABLED: "1",
              DOGFOOD_HOME: config.home,
              DOGFOOD_FIXTURE: JSON.stringify({ message, delivered, blocks, selection }),
            },
            stdout: "inherit",
            stderr: "inherit",
          },
        );
        expect(browser.exitCode).toBe(0);
        const selected = await Bun.file(selection).text();
        action = blocks[1].elements.find((item) => item.action_id + ":" + item.value === selected);
        expect(action).toBeDefined();
      }
      server.publish(
        "feedback",
        JSON.stringify({
          type: fixtureType.interactive,
          envelope_id: "rated",
          payload: {
            type: payload.feedback,
            api_app_id: owner.app,
            team: { id: owner.workspace },
            user: { id: owner.user },
            channel: { id: owner.channel },
            container: { channel_id: owner.channel, message_ts: delivered },
            message: { user: owner.bot, ts: delivered, thread_ts: message.ts },
            actions: [action],
          },
        }),
      );
      await until(() => acks.includes("rated"));
      const report = pilot(config.home, command.report);
      const record = pilot(config.home, command.show, "DOG-001");
      expect(record.exitCode).toBe(0);
      const saved = JSON.parse(record.stdout.toString());
      expect(saved).toMatchObject({
        run_id: 1,
        cli: "0.5.0",
        sdk: "0.3.0",
        feedback: rating.resolved,
      });
      expect(report.exitCode).toBe(0);
      const daily = JSON.parse(report.stdout.toString());
      expect(daily).toMatchObject({
        total: 1,
        delivered: 1,
        redeliveries: 1,
        ratings: { resolved: 1 },
      });
      expect(saved.tasks).toHaveLength(4);
      if (process.env["DOGFOOD_REPLAY"] === "1") {
        console.log("\nLocal replay · simulated Slack, scripted answers and rating");
        console.log("Owner DM", message.text);
        console.log(blocks[0].text.text);
        console.log(
          JSON.stringify(
            { cli: saved.cli, sdk: saved.sdk, tasks: saved.tasks, replies: posts.length, daily },
            null,
            2,
          ),
        );
      }
    } finally {
      await second.close();
    }
  } finally {
    server.stop(true);
  }
});
