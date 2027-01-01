import { testDir, removeTestDir } from "gettomo-test-support";
import { runtimeName, type RuntimeName } from "@gettomo/core";
import { expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPromptDriver, run } from "../src/index.ts";

const RealWebSocket = globalThis.WebSocket;
const offlineContext = new AsyncLocalStorage<boolean>();
const onlineWebSocketUrls = new Set<string>();
const offlineWebSocketAttempts: string[] = [];

class OfflineWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  readyState = OfflineWebSocket.CONNECTING;
  binaryType = "blob";
  bufferedAmount = 0;

  constructor(url: string | URL) {
    super();
    this.url = String(url);
    queueMicrotask(() => {
      if (this.readyState !== OfflineWebSocket.CONNECTING) return;
      this.readyState = OfflineWebSocket.CLOSED;
      this.dispatchEvent(new Event("error"));
      this.dispatchEvent(new Event("close"));
    });
  }

  send() {
    throw new Error("Offline WebSocket fixture cannot send.");
  }

  close() {
    this.readyState = OfflineWebSocket.CLOSED;
  }
}

globalThis.WebSocket = new Proxy(RealWebSocket, {
  construct(target, args) {
    const url = String(args[0]);
    if (offlineContext.getStore() === true && !onlineWebSocketUrls.has(url)) {
      offlineWebSocketAttempts.push(url);
      return new OfflineWebSocket(url);
    }
    return Reflect.construct(target, args);
  },
});

function interactiveSetup(
  overrides: Record<string, string | undefined> & {
    GETTOMO_RUNTIME?: RuntimeName;
    FRIENDS_RUNTIME?: RuntimeName;
  } = {},
  args: readonly string[] = ["setup"],
  initialConfig?: string,
) {
  offlineWebSocketAttempts.length = 0;
  const root = testDir("gettomo-setup-runtime-");
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(cwd);
  if (initialConfig !== undefined) {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.yaml"), initialConfig);
  }
  const stdin = Object.assign(new EventEmitter(), {
    isRaw: false,
    paused: true,
    setRawMode(this: { isRaw: boolean }, value: boolean) {
      this.isRaw = value;
    },
    pause(this: { paused: boolean }) {
      this.paused = true;
    },
    resume(this: { paused: boolean }) {
      this.paused = false;
    },
  });
  let output = "";
  const env = {
    HOME: root,
    PATH: "",
    NO_COLOR: "1",
    GETTOMO_HOME: home,
    GETTOMO_CODEX_BIN: "/bin/sh",
    GETTOMO_CODEX_MODELS: "fixture-model",
    GETTOMO_CLAUDE_BIN: "/nonexistent/claude",
    GETTOMO_HERDR_BIN: "/nonexistent/herdr",
    GETTOMO_REX_BIN: "/nonexistent/rex",
    ...overrides,
  };
  const prompts = createPromptDriver(
    stdin,
    (text) => {
      output += text;
    },
    env,
  );
  const result = offlineContext.run(true, () =>
    run(args, {
      env,
      cwd,
      entry: "/fixture",
      prompts,
      write: (text) => {
        output += text;
      },
    }),
  );
  const screen = () => Bun.stripANSI(output);
  const waitFor = async (text: string) => {
    const deadline = Date.now() + 5000;
    while (!output.includes(text)) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for " + text + "\n" + screen());
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const send = (keys: string) => stdin.emit("data", Buffer.from(keys));
  const config = () =>
    existsSync(join(home, "config.yaml")) ? readFileSync(join(home, "config.yaml"), "utf8") : null;
  return {
    result,
    screen,
    waitFor,
    send,
    config,
    offlineAttempts: () => [...offlineWebSocketAttempts],
    home,
    cleanup: () => removeTestDir(root),
  };
}

test("fresh setup with only Rex installed focuses Rex and one Enter creates the starter team", async () => {
  const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh" });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    expect(s.screen()).toContain("Paseo [not found]");
    expect(s.offlineAttempts()).toContain("ws://127.0.0.1:6767/ws");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("runtime menu lists detected runtimes first in runtimeNames order", async () => {
  const s = interactiveSetup({
    GETTOMO_HERDR_BIN: "/bin/sh",
    GETTOMO_REX_BIN: "/bin/sh",
  });
  try {
    await s.waitFor("Enter selects");
    const order = [
      ...s.screen().matchAll(/(Paseo|Herdr|Rex|Alma) \[(?:reachable|installed|not found)\]/g),
    ].map((match) => match[1]);
    expect(order).toEqual(["Herdr", "Rex", "Paseo", "Alma"]);
    expect(s.screen()).not.toMatch(/orca/i);
    expect(s.screen()).toContain("› Herdr");
    s.send("\x03");
    expect((await s.result).exitCode).toBe(1);
  } finally {
    s.cleanup();
  }
});

test("setup with no detected runtime shows an install hint first and Enter cancels cleanly", async () => {
  const s = interactiveSetup();
  try {
    await s.waitFor("Enter selects");
    const screen = s.screen();
    expect(screen).toContain("› Install or start a runtime, then rerun setup");
    expect(screen).toContain("Paseo [not found]");
    expect(screen.indexOf("Install or start a runtime")).toBeLessThan(
      screen.indexOf("Paseo [not found]"),
    );
    expect(s.offlineAttempts()).toContain("ws://127.0.0.1:6767/ws");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Setup cancelled.");
    expect(s.config()).toBeNull();
    expect(existsSync(join(s.home, "friends", "alex"))).toBe(false);
    expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
  } finally {
    s.cleanup();
  }
});

test("setup with no detected runtime still lets the owner pick one manually", async () => {
  const s = interactiveSetup();
  try {
    await s.waitFor("Enter selects");
    s.send("\x1b[B".repeat(3) + "\r");
    await s.waitFor("Starter team model");
    expect(s.screen()).toContain("Step 2/3 · Runtime · Rex");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("setup with no detected runtime keeps Herdr session validation when picked manually", async () => {
  const s = interactiveSetup();
  try {
    await s.waitFor("Enter selects");
    s.send("\x1b[B".repeat(2) + "\r");
    await s.waitFor("Herdr session");
    s.send("\r");
    await s.waitFor("Enter a valid named Herdr session.");
    s.send("\x03");
    const result = await s.result;
    expect(result.exitCode).toBe(1);
    expect(s.config()).toBeNull();
  } finally {
    s.cleanup();
  }
});

const paseoServerInfo = JSON.stringify({
  type: "session",
  message: {
    type: "status",
    payload: {
      status: "server_info",
      serverId: "fixture-server",
      protocolVersion: 1,
      features: {},
    },
  },
});

function paseoFixture() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, httpServer) {
      if (httpServer.upgrade(req)) return;
      return new Response("upgrade required", { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(paseoServerInfo);
      },
      message(ws, raw) {
        const data = JSON.parse(String(raw));
        if (data.type !== "session" || data.message?.type !== "get_providers_snapshot_request")
          return;
        const request = data.message;
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "get_providers_snapshot_response",
              payload: {
                requestId: request.requestId,
                cwd: request.cwd,
                generatedAt: new Date().toISOString(),
                entries: [
                  {
                    provider: "codex",
                    label: "Codex",
                    status: "ready",
                    enabled: true,
                    models: [
                      {
                        provider: "codex",
                        id: "fixture-model",
                        label: "fixture-model",
                        isDefault: true,
                        isSelectable: true,
                      },
                    ],
                  },
                ],
              },
            },
          }),
        );
      },
    },
  });
  const url = `ws://127.0.0.1:${server.port}/ws`;
  onlineWebSocketUrls.add(url);
  return {
    url,
    stop: () => {
      onlineWebSocketUrls.delete(url);
      server.stop(true);
    },
  };
}

test("reachable Paseo still skips the interactive Runtime menu", async () => {
  const paseo = paseoFixture();
  const s = interactiveSetup({ GETTOMO_PASEO_URL: paseo.url, GETTOMO_REX_BIN: "/bin/sh" });
  try {
    await s.waitFor("Starter team model");
    expect(s.screen()).not.toContain("Where GetTomo launches");
    expect(s.screen()).toContain("Step 2/3 · Runtime · Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    paseo.stop();
    s.cleanup();
  }
});

test("saved installed runtime remains focused in the Runtime menu", async () => {
  const s = interactiveSetup(
    { GETTOMO_HERDR_BIN: "/bin/sh", GETTOMO_REX_BIN: "/bin/sh" },
    ["setup"],
    `runtime: ${runtimeName.rex}\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    const order = [
      ...s.screen().matchAll(/(Paseo|Herdr|Rex|Alma) \[(?:reachable|installed|not found)\]/g),
    ].map((match) => match[1]);
    expect(order).toEqual(["Rex", "Paseo", "Herdr", "Alma"]);
    s.send("\x03");
    expect((await s.result).exitCode).toBe(1);
  } finally {
    s.cleanup();
  }
});

test("environment runtime remains focused when installed", async () => {
  const s = interactiveSetup({
    GETTOMO_RUNTIME: runtimeName.herdr,
    GETTOMO_REX_BIN: "/bin/sh",
    GETTOMO_HERDR_BIN: "/bin/sh",
  });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Herdr");
    const order = [
      ...s.screen().matchAll(/(Paseo|Herdr|Rex|Alma) \[(?:reachable|installed|not found)\]/g),
    ].map((match) => match[1]);
    expect(order).toEqual(["Herdr", "Paseo", "Rex", "Alma"]);
    s.send("\x03");
    expect((await s.result).exitCode).toBe(1);
  } finally {
    s.cleanup();
  }
});

test("saved missing runtime keeps base focus and config even when Herdr is available", async () => {
  const s = interactiveSetup(
    { GETTOMO_HERDR_BIN: "/bin/sh" },
    ["setup"],
    `runtime: ${runtimeName.rex}\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("saved offline Paseo keeps base focus, paseoUrl, and no-team flow when Rex is available", async () => {
  const s = interactiveSetup(
    { GETTOMO_REX_BIN: "/bin/sh" },
    ["setup"],
    `runtime: ${runtimeName.paseo}\npaseoUrl: ws://offline.invalid/ws\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(s.config()).toContain("paseoUrl: ws://offline.invalid/ws");
    expect(s.screen()).toContain("No ready models found on Paseo");
    expect(result.stdout).toContain("Teams: none");
    expect(existsSync(join(s.home, "friends", "alex"))).toBe(false);
    expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
  } finally {
    s.cleanup();
  }
});

test("saved offline Herdr keeps base focus and herdrSession when Rex is available", async () => {
  const s = interactiveSetup(
    { GETTOMO_REX_BIN: "/bin/sh", GETTOMO_HERDR_SESSION: undefined },
    ["setup"],
    `runtime: ${runtimeName.herdr}\nherdrSession: fixture\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Herdr");
    s.send("\r");
    await s.waitFor("Herdr session");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: herdr");
    expect(s.config()).toContain("herdrSession: fixture");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("GETTOMO_RUNTIME keeps base focus and Herdr flow when missing and Rex is available", async () => {
  const s = interactiveSetup({
    GETTOMO_RUNTIME: runtimeName.herdr,
    GETTOMO_REX_BIN: "/bin/sh",
    GETTOMO_HERDR_SESSION: undefined,
  });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Herdr");
    s.send("\r");
    await s.waitFor("Herdr session");
    s.send("fixture\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: herdr");
    expect(s.config()).toContain("herdrSession: fixture");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("FRIENDS_RUNTIME keeps base focus and config when missing and Herdr is available", async () => {
  const s = interactiveSetup({ FRIENDS_RUNTIME: runtimeName.rex, GETTOMO_HERDR_BIN: "/bin/sh" });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("--paseo-url flag keeps base focus for an offline URL when Rex is available", async () => {
  const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh" }, [
    "setup",
    "--paseo-url",
    "ws://offline.invalid/ws",
  ]);
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(s.config()).toContain("paseoUrl: ws://offline.invalid/ws");
    expect(s.screen()).toContain("No ready models found on Paseo");
    expect(result.stdout).toContain("Teams: none");
  } finally {
    s.cleanup();
  }
});

test("GETTOMO_RUNTIME keeps base flow when no runtime is detected", async () => {
  const s = interactiveSetup({
    GETTOMO_RUNTIME: runtimeName.herdr,
    GETTOMO_HERDR_SESSION: undefined,
  });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Herdr");
    expect(s.screen()).not.toContain("Install or start a runtime");
    s.send("\r");
    await s.waitFor("Herdr session");
    s.send("fixture\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: herdr");
    expect(s.config()).toContain("herdrSession: fixture");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("FRIENDS_RUNTIME keeps base flow when no runtime is detected", async () => {
  const s = interactiveSetup({ FRIENDS_RUNTIME: runtimeName.rex });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    expect(s.screen()).not.toContain("Install or start a runtime");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("--paseo-url flag keeps base flow when no runtime is detected", async () => {
  const s = interactiveSetup({}, ["setup", "--paseo-url", "ws://offline.invalid/ws"]);
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    expect(s.screen()).not.toContain("Install or start a runtime");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(s.config()).toContain("paseoUrl: ws://offline.invalid/ws");
    expect(result.stdout).toContain("Teams: none");
  } finally {
    s.cleanup();
  }
});

test("--herdr-session flag keeps base focus and validation error when Rex is available", async () => {
  const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh" }, [
    "setup",
    "--herdr-session",
    "fixture",
  ]);
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--herdr-session only applies to Herdr.");
    expect(s.config()).toBeNull();
    expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
  } finally {
    s.cleanup();
  }
});

test("saved missing runtime keeps base flow even when no runtime is detected", async () => {
  const s = interactiveSetup({}, ["setup"], `runtime: ${runtimeName.rex}\n`);
  try {
    await s.waitFor("Enter selects");
    const screen = s.screen();
    expect(screen).toContain("› Rex");
    expect(screen).not.toContain("Install or start a runtime");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("saved missing Rex keeps base focus even when Paseo is reachable", async () => {
  const paseo = paseoFixture();
  const s = interactiveSetup(
    { GETTOMO_PASEO_URL: paseo.url },
    ["setup"],
    `runtime: ${runtimeName.rex}\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    paseo.stop();
    s.cleanup();
  }
});

test.each([
  ["GETTOMO_PASEO_URL", "ws://offline.invalid/modern"],
  ["FRIENDS_PASEO_URL", "ws://offline.invalid/legacy"],
] as const)(
  "%s keeps base Paseo focus, URL, exit code, and no team when only Rex is available",
  async (variable, url) => {
    const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh", [variable]: url });
    try {
      await s.waitFor("Enter selects");
      expect(s.screen()).toContain("› Paseo");
      expect(s.screen()).not.toContain("Install or start a runtime");
      s.send("\r");
      const result = await s.result;
      expect(result.exitCode).toBe(0);
      expect(s.config()).toContain("runtime: paseo");
      expect(s.config()).toContain("paseoUrl: " + url);
      expect(result.stdout).toContain("Teams: none");
      expect(existsSync(join(s.home, "friends", "alex"))).toBe(false);
      expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
      expect(s.offlineAttempts()).toContain(url);
    } finally {
      s.cleanup();
    }
  },
);

test.each([
  ["GETTOMO_PASEO_URL", "ws://offline.invalid/modern-none"],
  ["FRIENDS_PASEO_URL", "ws://offline.invalid/legacy-none"],
] as const)(
  "%s keeps base Paseo flow, URL, exit code, and no team when no runtime is detected",
  async (variable, url) => {
    const s = interactiveSetup({ [variable]: url });
    try {
      await s.waitFor("Enter selects");
      expect(s.screen()).toContain("› Paseo");
      expect(s.screen()).not.toContain("Install or start a runtime");
      s.send("\r");
      const result = await s.result;
      expect(result.exitCode).toBe(0);
      expect(s.config()).toContain("runtime: paseo");
      expect(s.config()).toContain("paseoUrl: " + url);
      expect(result.stdout).toContain("Teams: none");
      expect(existsSync(join(s.home, "friends", "alex"))).toBe(false);
      expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
      expect(s.offlineAttempts()).toContain(url);
    } finally {
      s.cleanup();
    }
  },
);

test("modern and legacy PASEO_URL values coexist with modern precedence", async () => {
  const modern = "ws://offline.invalid/modern";
  const legacy = "ws://offline.invalid/legacy";
  const s = interactiveSetup({
    GETTOMO_REX_BIN: "/bin/sh",
    GETTOMO_PASEO_URL: modern,
    FRIENDS_PASEO_URL: legacy,
  });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(s.config()).toContain("paseoUrl: " + modern);
    expect(s.config()).not.toContain(legacy);
    expect(result.stdout).toContain("Teams: none");
    expect(s.offlineAttempts()).toContain(modern);
  } finally {
    s.cleanup();
  }
});

test("PASEO_URL env does not override a higher-priority runtime preference", async () => {
  const s = interactiveSetup({
    GETTOMO_REX_BIN: "/bin/sh",
    GETTOMO_RUNTIME: runtimeName.rex,
    GETTOMO_PASEO_URL: "ws://offline.invalid/custom",
  });
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    expect(s.screen()).not.toContain("› Paseo");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(s.config()).not.toContain("paseoUrl");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test.each([
  ["GETTOMO_HERDR_SESSION", "fixture"],
  ["FRIENDS_HERDR_SESSION", "fixture"],
] as const)(
  "%s environment alone keeps base Paseo focus when Rex is available",
  async (variable, session) => {
    const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh", [variable]: session });
    try {
      await s.waitFor("Enter selects");
      expect(s.screen()).toContain("› Paseo");
      s.send("\r");
      const result = await s.result;
      expect(result.exitCode).toBe(0);
      expect(s.config()).toContain("runtime: paseo");
      expect(result.stdout).toContain("Teams: none");
      expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
    } finally {
      s.cleanup();
    }
  },
);

test("--paseo-url flag outranks PASEO_URL env for saved URL and warning", async () => {
  const envUrl = "ws://offline.invalid/env";
  const flagUrl = "ws://offline.invalid/flag";
  const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh", GETTOMO_PASEO_URL: envUrl }, [
    "setup",
    "--paseo-url",
    flagUrl,
  ]);
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(s.config()).toContain("paseoUrl: " + flagUrl);
    expect(s.config()).not.toContain(envUrl);
    expect(s.screen()).toContain("GETTOMO_PASEO_URL overrides the saved paseo url.");
    expect(s.offlineAttempts()).toContain(flagUrl);
    expect(s.offlineAttempts()).not.toContain(envUrl);
  } finally {
    s.cleanup();
  }
});

test("PASEO_URL env overrides saved paseoUrl and is saved", async () => {
  const envUrl = "ws://offline.invalid/env";
  const savedUrl = "ws://offline.invalid/saved";
  const s = interactiveSetup(
    { GETTOMO_REX_BIN: "/bin/sh", GETTOMO_PASEO_URL: envUrl },
    ["setup"],
    `runtime: ${runtimeName.paseo}\npaseoUrl: ${savedUrl}\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Paseo");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: paseo");
    expect(s.config()).toContain("paseoUrl: " + envUrl);
    expect(s.screen()).not.toContain("overrides the saved paseo url");
    expect(s.offlineAttempts()).toContain(envUrl);
    expect(s.offlineAttempts()).not.toContain(savedUrl);
  } finally {
    s.cleanup();
  }
});

test("saved runtime preference outranks PASEO_URL env", async () => {
  const s = interactiveSetup(
    {
      GETTOMO_REX_BIN: "/bin/sh",
      GETTOMO_PASEO_URL: "ws://offline.invalid/custom",
    },
    ["setup"],
    `runtime: ${runtimeName.rex}\n`,
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).toContain("› Rex");
    expect(s.screen()).not.toContain("› Paseo");
    s.send("\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(s.config()).not.toContain("paseoUrl");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("empty saved config stays blocked before the Runtime menu", async () => {
  const s = interactiveSetup({ GETTOMO_REX_BIN: "/bin/sh" }, ["setup"], "");
  try {
    const result = await s.result;
    expect(result.exitCode).toBe(4);
    expect(result.stderr).toContain("Unreadable home config");
    expect(s.config()).toBe("");
    expect(s.screen()).not.toContain("Step 2/3 · Runtime");
    expect(existsSync(join(s.home, "groups", "engineering.yaml"))).toBe(false);
  } finally {
    s.cleanup();
  }
});

test("--runtime skips the interactive Runtime menu", async () => {
  const s = interactiveSetup({}, ["setup", "--runtime", runtimeName.rex]);
  try {
    await s.waitFor("Starter team model");
    expect(s.screen()).not.toContain("Where GetTomo launches");
    expect(s.screen()).toContain("Step 2/3 · Runtime · Rex");
    s.send("\r");
    const result = await s.result;
    expect(result.exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(result.stdout).toContain("Teammates: alex, max");
    expect(result.stdout).toContain("Teams: @engineering");
  } finally {
    s.cleanup();
  }
});

test("interactive setup can replace a retired Orca configuration", async () => {
  const s = interactiveSetup(
    { GETTOMO_REX_BIN: "/bin/sh" },
    ["setup"],
    "runtime: orca\npromptContextChars: 2048\n",
  );
  try {
    await s.waitFor("Enter selects");
    expect(s.screen()).not.toMatch(/orca/i);
    s.send("\x1b[B".repeat(2) + "\r");
    await s.waitFor("Starter team model");
    s.send("\r");
    expect((await s.result).exitCode).toBe(0);
    expect(s.config()).toContain("runtime: rex");
    expect(s.config()).toContain("promptContextChars: 2048");
  } finally {
    s.cleanup();
  }
});
