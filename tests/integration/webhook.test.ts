import { beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import { renameSync, chmodSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { bin, buildCli, sandbox } from "./cli-sandbox.ts";
beforeAll(buildCli);
const notify = ["monitor", "notify"];
const key = "test-private-token";
const script = "script";
const sent = "sent";
async function until(check: () => boolean, ms = 18000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw Error("Timed out waiting for webhook");
    await Bun.sleep(150);
  }
}
function fixture() {
  const s = sandbox();
  mkdirSync(s.home + "/monitors", { recursive: true });
  writeFileSync(
    s.home + "/monitors/ok",
    `#!/bin/sh
echo '{"state":"succeeded","text":"ready"}'
`,
    { mode: 0o700 },
  );
  const set = (url: string, input = key + "\n") => {
    const r = spawnSync(bin, [...notify, "set", url, "--key-stdin", "--json"], {
      cwd: s.dir,
      env: s.env({}),
      encoding: "utf8",
      input,
    });
    expect(r.stdout + r.stderr).not.toContain(key);
    if (r.status) throw Error(r.stdout + r.stderr);
    return JSON.parse(r.stdout);
  };
  return {
    ...s,
    set,
    db: s.home + "/webhook.db",
    add: () => s.json(["monitor", "add", script, "ok", "--title", "Deploy"]),
    start: () => s.json(["bridge", "start", "--interval", "1"]),
    stop: () => s.json(["bridge", "stop"]),
    show: () => s.json([...notify, "show"]),
  };
}
test("unpaired bridge sends one authenticated return across restart", async () => {
  const s = fixture();
  const requests: Request[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      requests.push(
        new Request(req.url, { headers: req.headers, method: req.method, body: await req.text() }),
      );
      return new Response(key);
    },
  });
  try {
    s.set(server.url + "hook");
    expect(statSync(s.db).mode & 0o777).toBe(0o600);
    s.add();
    s.start();
    await until(() => requests.length === 1);
    const req = requests[0]!;
    expect(req.headers.get("authorization")).toBe("Bearer " + key);
    expect(req.method).toBe("POST");
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("user-agent")).toBe("gettomo/" + s.run(["--version"]).stdout.trim());
    expect(await req.json()).toMatchObject({
      event: "monitor.ended",
      monitor: {
        id: "#m1",
        number: 1,
        state: "succeeded",
        text: "ready",
        recipe: script,
        title: "Deploy",
      },
      message: "#m1 Deploy — succeeded · ready",
    });
    s.stop();
    s.start();
    await Bun.sleep(2300);
    expect(requests).toHaveLength(1);
    const show = s.show();
    expect(JSON.stringify(show)).not.toContain(key);
    expect(show.deliveries[0].state).toBe(sent);
  } finally {
    s.stop();
    server.stop(true);
  }
}, 30000);

const state = {
  pending: "pending",
  posting: "posting",
  refused: "refused",
  unconfirmed: "unconfirmed",
  expired: "expired",
  skipped: "skipped",
  succeeded: "succeeded",
} as const;
const loopback = { hostname: "127.0.0.1", port: 0 };
const hang = () => new Promise<Response>(() => {});
test("HTTP outcomes, manual redirects, Retry-After and timeout are durable", async () => {
  const s = fixture();
  const statuses = [401, 404, 302, 429, 503, 503, 429, 500, 0];
  const calls: number[] = [];
  const server = Bun.serve({
    ...loopback,
    idleTimeout: 20,
    async fetch(req) {
      const id = ((await req.json()) as { monitor: { number: number } }).monitor.number;
      calls.push(id);
      const status = statuses[id - 1]!;
      if (!status) return hang();
      const headers = new Headers({ location: "/leak" });
      if (id === 4) headers.set("Retry-After", "7200");
      if (id === 5) headers.set("Retry-After", new Date(Date.now() + 120000).toUTCString());
      if (id === 7) headers.set("Retry-After", "bad");
      return new Response(key, { status, headers });
    },
  });
  try {
    s.set(server.url.href);
    for (const _ of statuses) s.add();
    s.start();
    await until(
      () => s.show().deliveries.some((row: { detail: string }) => row.detail === "TIMEOUT"),
      35000,
    );
    s.stop();
    const data = s.show().deliveries;
    expect(JSON.stringify(data)).not.toContain(key);
    expect(
      data
        .toSorted((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id))
        .map((r: { state: string }) => r.state),
    ).toEqual([
      state.refused,
      state.refused,
      state.refused,
      state.pending,
      state.pending,
      state.unconfirmed,
      state.refused,
      state.unconfirmed,
      state.unconfirmed,
    ]);
    expect(calls.toSorted()).toEqual(statuses.map((_, i) => i + 1));
    const db = new Database(s.db, { readonly: true });
    try {
      const rows = db
        .query<{ delay: number }, []>(
          "SELECT retry_at-time AS delay FROM deliveries WHERE retry_at IS NOT NULL ORDER BY id",
        )
        .all();
      expect(rows[0]!.delay).toBeGreaterThan(3599000);
      expect(rows[0]!.delay).toBeLessThanOrEqual(3600000);
      expect(rows[1]!.delay).toBeGreaterThan(118000);
    } finally {
      db.close();
    }
  } finally {
    s.stop();
    server.stop(true);
  }
}, 60000);

test("connection refused waits a minute, then delivers once when the receiver returns", async () => {
  const s = fixture();
  const down = Bun.serve({ ...loopback, fetch: () => new Response() });
  const url = down.url.href;
  const port = down.port;
  await down.stop(true);
  let calls = 0;
  let up: ReturnType<typeof Bun.serve> | undefined;
  try {
    s.set(url);
    s.add();
    s.start();
    await until(() => s.show().deliveries[0]?.state === state.pending);
    expect(s.show().deliveries[0].state).toBe(state.pending);
    up = Bun.serve({
      ...loopback,
      port: port!,
      fetch() {
        calls++;
        return new Response();
      },
    });
    await Bun.sleep(57000);
    expect(calls).toBe(0);
    await until(() => s.show().deliveries[0].state === sent);
    expect(calls).toBe(1);
  } finally {
    s.stop();
    up?.stop(true);
  }
}, 90000);

test("clear pauses retries, replacement drops the key, a new generation can reuse #m1", async () => {
  const s = fixture();
  const calls: [string, string | null][] = [];
  const server = Bun.serve({
    ...loopback,
    fetch(req) {
      const path = new URL(req.url).pathname;
      calls.push([path, req.headers.get("authorization")]);
      return path === "/old"
        ? new Response(null, { status: 429, headers: { "Retry-After": "3" } })
        : new Response();
    },
  });
  try {
    s.set(server.url + "old");
    s.add();
    s.start();
    await until(() => s.show().deliveries[0]?.state === state.pending);
    expect(s.json([...notify, "clear"]).url).toBeNull();
    await Bun.sleep(4000);
    expect(calls).toHaveLength(1);
    expect(s.show().deliveries[0].state).toBe(state.pending);
    s.json([...notify, "set", server.url + "new"]);
    await until(() => s.show().deliveries[0].state === sent);
    s.stop();
    renameSync(s.home + "/monitors.db", s.home + "/previous.db");
    s.add();
    s.start();
    await until(() => calls.length === 3 && s.show().deliveries[0].state === sent);
    expect(s.show().deliveries).toHaveLength(2);
    expect(calls).toEqual([
      ["/old", "Bearer " + key],
      ["/new", null],
      ["/new", null],
    ]);
  } finally {
    s.stop();
    server.stop(true);
  }
}, 35000);

const interruption = { crash: "crash", stop: "stop", overlap: "overlap", reset: "reset" } as const;
for (const kind of Object.values(interruption)) {
  test("no replay after " + kind + " during POST", async () => {
    const s = fixture();
    let count = 0;
    const server = Bun.serve({
      ...loopback,
      idleTimeout: 20,
      fetch() {
        count++;
        if (kind === interruption.reset) void server.stop(true);
        return hang();
      },
    });
    try {
      s.set(server.url.href);
      s.add();
      const { pid } = s.start();
      await until(() => count === 1);
      if (kind === interruption.reset) {
        await until(() => s.show().deliveries[0]?.state === state.unconfirmed);
        s.stop();
      } else {
        expect(s.show().deliveries[0].state).toBe(state.posting);
        if (kind === interruption.crash) {
          expect(pid).toBeGreaterThan(1);
          process.kill(pid, "SIGKILL");
          await until(() => !s.json(["bridge", "status"]).running);
        } else if (kind === interruption.overlap) {
          const first = s.runAsync(["bridge", "stop"]);
          await Bun.sleep(1200);
          const second = s.runAsync(["bridge", "stop"]);
          for (const r of await Promise.all([first, second])) expect(r.status).toBe(0);
        } else s.stop();
        expect(s.show().deliveries[0].state).toBe(state.posting);
      }
      s.start();
      await until(() => s.show().deliveries[0]?.state === state.unconfirmed);
      await Bun.sleep(1300);
      expect(count).toBe(1);
      expect(s.show().deliveries[0].state).toBe(state.unconfirmed);
    } finally {
      s.stop();
      server.stop(true);
    }
  }, 30000);
}

test("validation, key redaction, permissions and damaged store isolation", async () => {
  const s = fixture();
  const url = "https://example.invalid/hook";
  expect(s.show().url).toBeNull();
  for (const invalid of [
    "http://example.org",
    "http://127.1",
    "http://localhost.example",
    "ftp://localhost",
    "https://user:" + key + "@localhost",
    url + "a".repeat(2048),
  ]) {
    const r = s.run([...notify, "set", invalid, "--json"]);
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).not.toContain(key);
  }
  for (const valid of ["http://localhost", "http://[::1]", url])
    expect(s.set(valid).url).toBe(valid);
  for (const input of ["\n", key + "\n\n"]) expect(() => s.set(url, input)).toThrow("invalid");
  const r = s.run([...notify, "show"]);
  expect(r.stdout + r.stderr).not.toContain(key);
  expect(r.stdout).toContain("key: set");
  chmodSync(s.db, 0o644);
  expect(s.json([...notify, "show"], 4).error.code).toBe("blocked");
  chmodSync(s.db, 0o600);
  writeFileSync(s.db, key);
  for (const action of [["set", url], ["clear"], ["show"]]) {
    const result = s.run([...notify, ...action, "--json"]);
    expect(result.status).toBe(4);
    expect(result.stdout + result.stderr).not.toContain(key);
  }
  try {
    s.add();
    s.start();
    await until(() => s.json(["monitor", "show", "1"]).state === state.succeeded);
    expect(await Bun.file(s.db).text()).toBe(key);
  } finally {
    s.stop();
  }
}, 30000);

test("terminal backlog skips stopped and stale entries, expires pending retries", async () => {
  const s = fixture();
  const calls: number[] = [];
  const server = Bun.serve({
    ...loopback,
    async fetch(req) {
      const { monitor } = (await req.json()) as { monitor: { number: number } };
      calls.push(monitor.number);
      return monitor.number === 1
        ? new Response(null, { status: 503, headers: { "Retry-After": "3600" } })
        : new Response();
    },
  });
  const path = s.home + "/monitors.db";
  const old = new Date(Date.now() - 86401000).toISOString();
  function finish(id: number, status: string, endedAt = new Date().toISOString()) {
    const db = new Database(path);
    try {
      const row = db
        .query<{ body: string }, [number]>("SELECT body FROM monitors WHERE id=?")
        .get(id)!;
      const body = JSON.stringify({
        ...JSON.parse(row.body),
        state: status,
        endedAt,
        updatedAt: endedAt,
        consecutiveErrors: status === "broken" ? 5 : 0,
      });
      db.run("UPDATE monitors SET body=?,state=?,digest=? WHERE id=?", [
        body,
        status,
        new Bun.CryptoHasher("sha256").update(body).digest("hex"),
        id,
      ]);
    } finally {
      db.close();
    }
  }
  try {
    for (const status of [
      state.succeeded,
      "failed",
      state.expired,
      "broken",
      "stopped",
      state.succeeded,
    ]) {
      const { id } = s.add();
      finish(id, status, id === 6 ? old : undefined);
    }
    s.start();
    await Bun.sleep(1100);
    s.set(server.url.href);
    await until(() => s.show().deliveries.length === 5);
    s.stop();
    expect(calls.toSorted()).toEqual([1, 2, 3, 4]);
    expect(s.show().deliveries).toContainEqual(
      expect.objectContaining({ id: "#m6", state: state.skipped }),
    );
    finish(1, state.succeeded, old);
    s.start();
    await until(() => s.show().deliveries[0].state === state.expired);
    expect(calls).toHaveLength(4);
  } finally {
    s.stop();
    server.stop(true);
  }
}, 30000);

test("one POST at a time, then show the latest ten across clear", async () => {
  const s = fixture();
  const first = Promise.withResolvers<Response>();
  const calls: number[] = [];
  const server = Bun.serve({
    ...loopback,
    idleTimeout: 20,
    async fetch(req) {
      const { monitor } = (await req.json()) as { monitor: { number: number } };
      calls.push(monitor.number);
      return calls.length === 1 ? first.promise : new Response(null, { status: 204 });
    },
  });
  try {
    // Let the bridge finish all checks first so the full backlog is due at once.
    s.start();
    for (let id = 1; id <= 11; id++) s.add();
    await until(
      () =>
        s
          .json(["monitor", "list"])
          .filter((row: { state: string }) => row.state === state.succeeded).length === 11,
    );
    s.set(server.url.href);
    await until(() => calls.length > 0);
    await Bun.sleep(1500);
    expect(calls).toEqual([1]);
    first.resolve(new Response());
    await until(() => calls.length === 11 && s.show().deliveries[0].state === sent);
    const rows = s.json([...notify, "clear"]).deliveries;
    expect(rows.map((r: { id: string }) => r.id)).toEqual(
      Array.from({ length: 10 }, (_, i) => "#m" + (11 - i)),
    );
    expect(s.show()).toEqual({ url: null, key: "none", deliveries: rows });
  } finally {
    first.resolve(new Response());
    s.stop();
    server.stop(true);
  }
}, 45000);
