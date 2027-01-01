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
  function finish(id: number, status: string, endedAt = new Date().toISOString()) {
    const db = new Database(s.home + "/monitors.db");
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
  return {
    finish,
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
    // Keep the target cleared past the minimum retry delay.
    await Bun.sleep(61000);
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
}, 90000);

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
  const error = s.json([...notify, "show"], 4).error;
  expect(error.code).toBe("blocked");
  expect(error.message).toContain("chmod 600 " + s.db);
  expect(error.message).not.toContain(key);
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
  const old = new Date(Date.now() - 86401000).toISOString();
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
      s.finish(id, status, id === 6 ? old : undefined);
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
    s.finish(1, state.succeeded, old);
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

test("damaged pending and posting receipts stay untouched while a healthy neighbor sends", async () => {
  const s = fixture();
  const calls: number[] = [];
  const server = Bun.serve({
    ...loopback,
    async fetch(req) {
      const { monitor } = (await req.json()) as { monitor: { number: number } };
      calls.push(monitor.number);
      return new Response();
    },
  });
  try {
    s.set(server.url.href);
    for (let id = 1; id <= 4; id++) s.finish(s.add().id, state.succeeded);
    s.start();
    await until(() => calls.length === 4);
    s.stop();
    const db = new Database(s.db);
    try {
      db.run("UPDATE deliveries SET state='pending' WHERE id=1");
      expect(s.json([...notify, "show"], 4).error.code).toBe("blocked");
      db.run("UPDATE deliveries SET state='posting' WHERE id=2");
      db.run("UPDATE deliveries SET state='pending',detail='HTTP 503' WHERE id=3");
      db.run("UPDATE deliveries SET state='pending',detail='ECONNREFUSED',retry_at=-1 WHERE id=4");
    } finally {
      db.close();
    }
    const healthy = s.add().id;
    s.finish(healthy, state.succeeded);
    s.start();
    await until(() => calls.includes(healthy));
    s.stop();
    expect(calls).toEqual([1, 2, 3, 4, 5]);
    for (const action of ["show", "clear"])
      expect(s.json([...notify, action], 4).error.code).toBe("blocked");
    const read = new Database(s.db, { readonly: true });
    try {
      expect(read.query("SELECT state,detail FROM deliveries WHERE id=2").get()).toEqual({
        state: state.posting,
        detail: "HTTP 200",
      });
    } finally {
      read.close();
    }
  } finally {
    s.stop();
    server.stop(true);
  }
}, 30000);

test("Retry-After honors all HTTP dates in UTC and rejects malformed dates", async () => {
  const s = fixture();
  const date = new Date(Date.now() + 300000);
  const imf = date.toUTCString();
  const [, day, month, year, time] = imf.split(" ");
  const weekday = date.toLocaleString("en-US", { weekday: "long", timeZone: "UTC" });
  const values = [
    imf,
    `${weekday}, ${day}-${month}-${year!.slice(-2)} ${time} GMT`,
    `${imf.slice(0, 3)} ${month} ${String(Number(day)).padStart(2, " ")} ${time} ${year}`,
    "bogus 2026 GMT",
    "bogus 2026 GMT",
    "Fri, 31 Feb 2026 00:00:00 GMT",
  ];
  let calls = 0;
  const server = Bun.serve({
    ...loopback,
    async fetch(req) {
      const id = ((await req.json()) as { monitor: { number: number } }).monitor.number;
      calls++;
      return new Response(null, {
        status: id % 2 ? 503 : 429,
        headers: { "Retry-After": values[id - 1]! },
      });
    },
  });
  try {
    s.set(server.url.href);
    for (const _ of values) s.finish(s.add().id, state.succeeded);
    s.start();
    await until(() => calls >= values.length);
    await Bun.sleep(1200);
    s.stop();
    const due = Math.floor(date.getTime() / 1000) * 1000;
    const db = new Database(s.db, { readonly: true });
    try {
      expect(db.query("SELECT state,retry_at FROM deliveries ORDER BY id").all()).toEqual([
        ...Array.from({ length: 3 }, () => ({ state: state.pending, retry_at: due })),
        ...[state.refused, state.unconfirmed, state.refused].map((outcome) => ({
          state: outcome,
          retry_at: null,
        })),
      ]);
    } finally {
      db.close();
    }
    expect(calls).toBe(values.length);
  } finally {
    s.stop();
    server.stop(true);
  }
}, 30000);

test("HTTP 600 leaves an unconfirmed receipt that show and clear can read", async () => {
  const s = fixture();
  let calls = 0;
  const server = Bun.listen({
    ...loopback,
    socket: {
      data(socket) {
        calls++;
        socket.end("HTTP/1.1 600 Custom\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      },
    },
  });
  try {
    s.set("http://127.0.0.1:" + server.port + "/hook");
    s.add();
    s.start();
    await until(() => calls > 0);
    s.stop();
    expect(s.show().deliveries[0]).toMatchObject({ state: state.unconfirmed, detail: "UNKNOWN" });
    expect(s.json([...notify, "clear"]).url).toBeNull();
  } finally {
    s.stop();
    server.stop(true);
  }
}, 30000);

test("pending receipts expire after monitor store replacement even without a target", async () => {
  const s = fixture();
  let calls = 0;
  const server = Bun.serve({
    ...loopback,
    fetch() {
      calls++;
      return calls === 1
        ? new Response(null, { status: 503, headers: { "Retry-After": "3600" } })
        : new Response();
    },
  });
  try {
    s.set(server.url.href);
    const id = s.add().id;
    const deadline = Date.now() + 7000;
    s.finish(id, state.succeeded, new Date(deadline - 86400000).toISOString());
    s.start();
    await until(() => s.show().deliveries[0]?.state === state.pending);
    s.stop();
    const db = new Database(s.db, { readonly: true });
    try {
      expect(db.query("SELECT deadline FROM deliveries").get()).toEqual({ deadline });
    } finally {
      db.close();
    }
    renameSync(s.home + "/monitors.db", s.home + "/previous.db");
    s.add();
    s.start();
    await until(() => calls === 2);
    s.json([...notify, "clear"]);
    await Bun.sleep(Math.max(0, deadline - Date.now()) + 2100);
    expect(
      s
        .show()
        .deliveries.map((r: { state: string }) => r.state)
        .toSorted(),
    ).toEqual([state.expired, sent]);
    expect(calls).toBe(2);
  } finally {
    s.stop();
    server.stop(true);
  }
}, 30000);

test("verbose fetch cannot print the bearer key from the foreground bridge", async () => {
  const s = fixture();
  let authenticated = false;
  const server = Bun.serve({
    ...loopback,
    fetch(req) {
      authenticated = req.headers.get("authorization") === "Bearer " + key;
      return new Response();
    },
  });
  try {
    s.set(server.url.href);
    s.add();
    const child = Bun.spawn([bin, "bridge", "run", "--interval", "1"], {
      cwd: s.dir,
      env: s.env({ BUN_CONFIG_VERBOSE_FETCH: "curl" }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    try {
      await until(() => authenticated);
      s.stop();
      expect(await child.exited).toBe(0);
      const [stdout, stderr] = await output;
      // Assert on booleans so a regression doesn't echo even the synthetic token.
      expect(stdout.includes(key)).toBe(false);
      expect(stderr.includes(key)).toBe(false);
      expect(s.show().deliveries[0].state).toBe(sent);
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  } finally {
    server.stop(true);
  }
}, 30000);

for (const [kind, header] of [
  ["pre-1900", "Sun Dec 31 23:59:59 1899"],
  ["midday leap second", "Sat, 31 Dec 2016 12:34:60 GMT"],
] as const)
  test(kind + " Retry-After on 503 stays unconfirmed after one POST", async () => {
    const s = fixture();
    let calls = 0;
    const server = Bun.serve({
      ...loopback,
      fetch() {
        calls++;
        return new Response(null, {
          status: 503,
          headers: { "Retry-After": header },
        });
      },
    });
    try {
      s.set(server.url.href);
      s.add();
      s.start();
      await until(() => calls > 0);
      await Bun.sleep(2500);
      s.stop();
      expect(calls).toBe(1);
      expect(s.show().deliveries[0].state).toBe(state.unconfirmed);
    } finally {
      s.stop();
      server.stop(true);
    }
  }, 30000);
