import { expect, spyOn, test } from "bun:test";
import { monitorState, monitorRecipe } from "@gettomo/core";
import { testDir, removeTestDir } from "gettomo-test-support";
import type { Execute } from "../src/config.ts";
import { startWebhook } from "../src/webhook-return.ts";
import { retryAfter } from "../src/webhook-retry.ts";
import {
  access,
  configureWebhook,
  delivery,
  openWebhook,
  validReceipt,
} from "../src/webhook-store.ts";

// The daemon merges CLI stop requests before calling the worker. Exercise its
// returned stop directly to verify that both callers join the identical wait.
test("overlapping stops share one drain and save an answer inside the deadline", async () => {
  const home = testDir("webhook-drain-");
  const received = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      received.resolve();
      return answer.promise;
    },
  });
  const execute = (async () => ({
    generation: "test",
    entries: [
      {
        id: 1,
        title: "Deploy",
        recipe: monitorRecipe.script,
        state: monitorState.succeeded,
        endedAt: new Date().toISOString(),
        lastText: "done",
      },
    ],
  })) as Execute;
  configureWebhook(home, { url: server.url.href, key: null });
  const stop = startWebhook(home, execute, "test");
  try {
    await received.promise;
    const first = stop();
    expect(stop()).toBe(first);
    answer.resolve(new Response());
    await first;
    expect(configureWebhook(home).deliveries[0]?.state).toBe(delivery.sent);
    expect(stop()).toBe(first);
  } finally {
    server.stop(true);
    await stop();
    removeTestDir(home);
  }
});

test("Retry-After counts the leap second at the end of 2016", () => {
  const midnight = Date.UTC(2017, 0, 1);
  expect(retryAfter("Sat, 31 Dec 2016 23:59:60 GMT", midnight - 2000)).toBe(midnight);
  expect(retryAfter("Sat, 31 Dec 2016 23:59:61 GMT", midnight - 2000)).toBeUndefined();
});

// Run a complete pass with a fixed clock. The CLI can't schedule a clock step
// between header parsing and receipt settlement or between recovery and claim.
const deadline = Date.UTC(2027, 0, 2);
const monitor = {
  id: 1,
  title: "Deploy",
  recipe: monitorRecipe.script,
  state: monitorState.succeeded,
  endedAt: new Date(deadline - 86400000).toISOString(),
  lastText: "ready",
};
const generation = { current: "current", replacement: "replacement" } as const;
async function pass(home: string, execute: Execute) {
  const stop = startWebhook(home, execute, "test");
  await Bun.sleep(0);
  await stop();
}
const current = (async () => ({ generation: generation.current, entries: [monitor] })) as Execute;
const unavailable = () => new Response(null, { status: 503, headers: { "Retry-After": "3600" } });
test("a 1 ms clock rollback at settlement preserves the capped pending retry", async () => {
  const home = testDir("webhook-clock-");
  const now = deadline - 7200000;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const request = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        const response = unavailable();
        clock.mockReturnValue(now - 1).mockReturnValueOnce(now);
        return response;
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    configureWebhook(home, { url: "https://example.invalid", key: null });
    await pass(home, current);
    expect(configureWebhook(home).deliveries[0]).toMatchObject({
      state: delivery.pending,
      time: new Date(now - 1).toISOString(),
    });
    const db = openWebhook(home, access.read)!;
    try {
      expect(db.query("SELECT retry_at FROM deliveries").get()).toEqual({
        retry_at: now - 1 + 3600000,
      });
    } finally {
      db.close();
    }
  } finally {
    request.mockRestore();
    clock.mockRestore();
    removeTestDir(home);
  }
});

for (const source of Object.values(generation)) {
  test("pending expires at exact deadline for " + source + " generation", async () => {
    const home = testDir("webhook-deadline-");
    const clock = spyOn(Date, "now").mockReturnValue(deadline - 3600000);
    const request = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(unavailable())
      .mockResolvedValue(new Response());
    try {
      configureWebhook(home, { url: "https://example.invalid", key: null });
      await pass(home, current);
      expect(configureWebhook(home).deliveries[0]?.state).toBe(delivery.pending);
      // For the current store cross the boundary after recovery, just before claim.
      clock.mockReturnValue(source === generation.current ? deadline - 1 : deadline);
      await pass(home, (async () => {
        clock.mockReturnValue(deadline);
        return { generation: source, entries: source === generation.current ? [monitor] : [] };
      }) as Execute);
      expect(configureWebhook(home).deliveries[0]?.state).toBe(delivery.expired);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
      clock.mockRestore();
      removeTestDir(home);
    }
  });
}

for (const [status, header] of [
  [503, "Sat, 31 Dec 2016 23:59:59 GMT"],
  [429, "0"],
] as const) {
  test("retry floor for HTTP " + status + " with Retry-After " + header, async () => {
    const home = testDir("webhook-floor-");
    const now = deadline - 7200000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const request = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(null, { status, headers: { "Retry-After": header } }))
      .mockResolvedValue(new Response());
    try {
      configureWebhook(home, { url: "https://example.invalid", key: null });
      await pass(home, current);
      expect(configureWebhook(home).deliveries[0]?.state).toBe(delivery.pending);
      clock.mockReturnValue(now + 59999);
      await pass(home, current);
      expect(request).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 60000);
      await pass(home, current);
      expect(request).toHaveBeenCalledTimes(2);
      expect(configureWebhook(home).deliveries[0]?.state).toBe(delivery.sent);
    } finally {
      request.mockRestore();
      clock.mockRestore();
      removeTestDir(home);
    }
  });
}

test("stored Retry-After retry window includes both boundaries", () => {
  const time = deadline - 7200000;
  for (const detail of ["HTTP 429", "HTTP 503"] as const) {
    const valid = (delay: number) =>
      validReceipt({
        id: monitor.id,
        generation: generation.current,
        state: delivery.pending,
        detail,
        time,
        deadline,
        retry_at: time + delay,
      });
    expect(valid(59999)).toBe(false);
    expect(valid(60000)).toBe(true);
    expect(valid(120000)).toBe(true);
    expect(valid(3600000)).toBe(true);
    expect(valid(3600001)).toBe(false);
  }
});
