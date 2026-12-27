// Test-only Socket Mode listener. Run it out of process to interrupt a pending post.
import { runtime } from "@gettomo/sdk";
import { LogLevel, SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";
import { type Binding, connect } from "./slack.ts";
import type { Connection } from "./team.ts";

export function listen(config: Connection, binding: Binding, port: number) {
  if (config.runtime !== runtime.scripted || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Expected scripted runtime and a loopback port.");
  const opts = { slackApiUrl: `http://127.0.0.1:${port}/`, retryConfig: { retries: 0 } };
  return connect(
    config,
    binding,
    new WebClient("test-only", opts),
    new SocketModeClient({
      appToken: "test-only",
      clientOptions: opts,
      autoReconnectEnabled: false,
      logLevel: LogLevel.ERROR,
    }),
  );
}

if (import.meta.main) {
  const { config, binding, port } = await Bun.stdin.json();
  const { lab } = await listen(config, binding, port);
  for (;;) {
    await lab.tick();
    await Bun.sleep(25);
  }
}
