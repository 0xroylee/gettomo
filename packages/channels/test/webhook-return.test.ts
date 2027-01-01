import { expect, test } from "bun:test";
import { monitorState, monitorRecipe } from "@gettomo/core";
import { testDir, removeTestDir } from "gettomo-test-support";
import type { Execute } from "../src/config.ts";
import { startWebhook } from "../src/webhook-return.ts";
import { configureWebhook, delivery } from "../src/webhook-store.ts";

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
