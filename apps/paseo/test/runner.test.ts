import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPanel } from "../server/runner";
import { action, isValidModelId } from "../shared/contracts";

function withTempCli(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "panel-"));
  const binary = join(dir, "gettomo");
  writeFileSync(binary, script, { mode: 0o700 });
  return {
    dir,
    binary,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("host runner separates flags from user text and projects only panel data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-"));
  const original = process.env["GETTOMO_BIN"];
  try {
    const binary = join(dir, "gettomo");
    process.env["GETTOMO_BIN"] = binary;
    await expect(runPanel(dir, "host", { kind: "list" })).rejects.toThrow();
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
const args=process.argv.slice(2);
if(args[0]!=="panel" || args[3]!=="host" || args.at(-3)!=="--" || args.at(-2)!=="max" || args.at(-1)!=="--home not-a-path")process.exit(1);
console.log(JSON.stringify({targets:[{name:"max",detail:"worker",memory:"private"}],sessions:[],receipt:null,extra:"secret"}))`,
      { mode: 0o700 },
    );
    const data = await runPanel(dir, "host", {
      kind: "ask",
      target: "max",
      prompt: "--home not-a-path",
      requestId: crypto.randomUUID(),
    });
    expect(data.targets).toEqual([{ name: "max", detail: "worker" }]);
    expect(JSON.stringify(data)).not.toMatch(/private|secret/);
    expect(
      action.safeParse({ kind: "ask", target: "--home", prompt: "text", requestId: data.requestId })
        .success,
    ).toBe(false);
  } finally {
    if (original === undefined) delete process.env["GETTOMO_BIN"];
    else process.env["GETTOMO_BIN"] = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host runner loads thread details and strips unknown fields", async () => {
  const original = process.env["GETTOMO_BIN"];
  const cli = withTempCli(`#!/usr/bin/env bun
const args = process.argv.slice(2);
if (JSON.stringify(args) !== JSON.stringify(["panel", "--json", "--host-id", "host", "--thread", "42"])) {
  process.exit(1);
}
console.log(JSON.stringify({
  targets: [{ name: "@core", detail: "group" }],
  sessions: [{ agentId: "ag-1", taskId: 42, friend: "max", status: "idle", taskStatus: "completed", canCollect: false, secretPath: "/tmp/x" }],
  receipt: null,
  thread: {
    rootId: 42,
    target: "@core",
    extraRoot: "hidden",
    turns: [{
      taskId: 42,
      kind: "group",
      friend: "max",
      agentId: "ag-1",
      status: "completed",
      prompt: "Ship feature",
      reply: "Assigned Ada.",
      createdAt: "2026-12-22T08:00:00Z",
      updatedAt: "2026-12-22T08:05:00Z",
      memory: "private-memory",
      workers: [{
        ordinal: 1,
        member: "ada",
        instructions: "Write tests",
        dependsOn: [],
        status: "completed",
        taskId: 43,
        agentId: "ag-2",
        reply: "Done",
        paths: ["/secret/path"]
      }],
      synthesis: {
        taskId: 44,
        friend: "max",
        agentId: "ag-1",
        status: "completed",
        reply: "All done",
        extra: "strip-me"
      }
    }]
  }
}));`);
  try {
    process.env["GETTOMO_BIN"] = cli.binary;
    const data = await runPanel(cli.dir, "host", { kind: "thread", taskId: 42 });
    expect(data.thread).toEqual({
      rootId: 42,
      target: "@core",
      turns: [
        {
          taskId: 42,
          kind: "group",
          friend: "max",
          agentId: "ag-1",
          status: "completed",
          prompt: "Ship feature",
          reply: "Assigned Ada.",
          createdAt: "2026-12-22T08:00:00Z",
          updatedAt: "2026-12-22T08:05:00Z",
          workers: [
            {
              ordinal: 1,
              member: "ada",
              instructions: "Write tests",
              dependsOn: [],
              status: "completed",
              taskId: 43,
              agentId: "ag-2",
              reply: "Done",
            },
          ],
          synthesis: {
            taskId: 44,
            friend: "max",
            agentId: "ag-1",
            status: "completed",
            reply: "All done",
          },
        },
      ],
    });
    expect(JSON.stringify(data)).not.toMatch(/secretPath|extraRoot|private-memory|strip-me/);
  } finally {
    if (original === undefined) delete process.env["GETTOMO_BIN"];
    else process.env["GETTOMO_BIN"] = original;
    cli.cleanup();
  }
});

test("host runner loads agents catalog including nested model IDs and strips unknown fields", async () => {
  expect(isValidModelId("opencode/opencode/flash")).toBe(true);
  expect(isValidModelId("-bad/model")).toBe(false);

  const original = process.env["GETTOMO_BIN"];
  const cli = withTempCli(`#!/usr/bin/env bun
const args = process.argv.slice(2);
if (JSON.stringify(args) !== JSON.stringify(["panel", "--json", "--host-id", "host", "--agents"])) {
  process.exit(1);
}
console.log(JSON.stringify({
  targets: [],
  sessions: [],
  receipt: null,
  agents: {
    models: [
      { id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", isDefault: true, apiKey: "nope" },
      { id: "opencode/opencode/flash", label: "OpenCode Flash", isDefault: false }
    ],
    friends: [{ name: "ada", preset: "engineer", model: "anthropic/claude-sonnet-4-5", description: "Builds", role: "Write code", readable: true, memory: "secret", paths: ["/x"] }],
    groups: [{ name: "core", lead: "max", members: ["max", "ada"], readable: true, internal: "hide" }]
  }
}));`);
  try {
    process.env["GETTOMO_BIN"] = cli.binary;
    const data = await runPanel(cli.dir, "host", { kind: "agents" });
    expect(data.agents).toEqual({
      models: [
        { id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", isDefault: true },
        { id: "opencode/opencode/flash", label: "OpenCode Flash", isDefault: false },
      ],
      friends: [
        {
          name: "ada",
          preset: "engineer",
          model: "anthropic/claude-sonnet-4-5",
          description: "Builds",
          role: "Write code",
          readable: true,
        },
      ],
      groups: [{ name: "core", lead: "max", members: ["max", "ada"], readable: true }],
    });
    expect(JSON.stringify(data)).not.toMatch(/apiKey|secret|internal/);
  } finally {
    if (original === undefined) delete process.env["GETTOMO_BIN"];
    else process.env["GETTOMO_BIN"] = original;
    cli.cleanup();
  }
});

test("host runner separates create-friend and update-friend fields after -- and strips extra output", async () => {
  const original = process.env["GETTOMO_BIN"];
  const cli = withTempCli(`#!/usr/bin/env bun
const args = process.argv.slice(2);
const expectedCreateWithPreset = [
  "panel", "--json", "--host-id", "host",
  "--create-friend", "ada",
  "--model", "anthropic/claude-sonnet-4-5",
  "--preset", "engineer",
  "--", "--home evil", "--home evil"
];
const expectedCreateWithoutPreset = [
  "panel", "--json", "--host-id", "host",
  "--create-friend", "ada",
  "--model", "opencode/opencode/flash",
  "--", "--home evil", "Custom role"
];
const expectedUpdate = [
  "panel", "--json", "--host-id", "host",
  "--update-friend", "ada",
  "--model", "anthropic/claude-sonnet-4-5",
  "--", "--home evil", "Updated role"
];
const actual = JSON.stringify(args);
if (
  actual !== JSON.stringify(expectedCreateWithPreset) &&
  actual !== JSON.stringify(expectedCreateWithoutPreset) &&
  actual !== JSON.stringify(expectedUpdate)
) {
  process.exit(1);
}
console.log(JSON.stringify({
  targets: [{ name: "ada", detail: "engineer" }],
  sessions: [],
  receipt: null,
  memory: "leaked-memory",
  paths: ["/private/profile"],
  agents: {
    models: [{ id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", isDefault: true }],
    friends: [{ name: "ada", preset: "engineer", model: "anthropic/claude-sonnet-4-5", description: "--home evil", role: "--home evil", readable: true, memory: "secret-mem", paths: ["/etc/passwd"] }],
    groups: []
  }
}));`);
  try {
    process.env["GETTOMO_BIN"] = cli.binary;
    expect(
      action.safeParse({
        kind: "create-friend",
        name: "ada",
        model: "anthropic/claude-sonnet-4-5",
        preset: "custom",
        description: "desc",
        role: "role",
      }).success,
    ).toBe(false);

    const createdWithPreset = await runPanel(cli.dir, "host", {
      kind: "create-friend",
      name: "ada",
      model: "anthropic/claude-sonnet-4-5",
      preset: "engineer",
      description: "--home evil",
      role: "--home evil",
    });
    expect(createdWithPreset.agents?.friends).toEqual([
      {
        name: "ada",
        preset: "engineer",
        model: "anthropic/claude-sonnet-4-5",
        description: "--home evil",
        role: "--home evil",
        readable: true,
      },
    ]);
    expect(JSON.stringify(createdWithPreset)).not.toMatch(
      /leaked-memory|secret-mem|\/private\/profile|\/etc\/passwd/,
    );

    const createdCustom = await runPanel(cli.dir, "host", {
      kind: "create-friend",
      name: "ada",
      model: "opencode/opencode/flash",
      description: "--home evil",
      role: "Custom role",
    });
    expect(createdCustom.targets).toEqual([{ name: "ada", detail: "engineer" }]);

    const updated = await runPanel(cli.dir, "host", {
      kind: "update-friend",
      name: "ada",
      model: "anthropic/claude-sonnet-4-5",
      description: "--home evil",
      role: "Updated role",
    });
    expect(updated.targets).toEqual([{ name: "ada", detail: "engineer" }]);
    expect(JSON.stringify(updated)).not.toMatch(
      /leaked-memory|secret-mem|\/private\/profile|\/etc\/passwd/,
    );
  } finally {
    if (original === undefined) delete process.env["GETTOMO_BIN"];
    else process.env["GETTOMO_BIN"] = original;
    cli.cleanup();
  }
});

test("host runner runs create-group and rejects invalid slugs", async () => {
  const original = process.env["GETTOMO_BIN"];
  const cli = withTempCli(`#!/usr/bin/env bun
const args = process.argv.slice(2);
const expected = ["panel", "--json", "--host-id", "host", "--create-group", "core", "--lead", "max", "--", "max,ada"];
if (JSON.stringify(args) !== JSON.stringify(expected)) {
  process.exit(1);
}
console.log(JSON.stringify({
  targets: [{ name: "@core", detail: "group" }],
  sessions: [],
  receipt: null,
  agents: {
    models: [],
    friends: [],
    groups: [{ name: "core", lead: "max", members: ["max", "ada"], readable: true, secret: "nope" }]
  }
}));`);
  try {
    process.env["GETTOMO_BIN"] = cli.binary;
    const data = await runPanel(cli.dir, "host", {
      kind: "create-group",
      name: "core",
      lead: "max",
      members: ["max", "ada"],
    });
    expect(data.agents?.groups).toEqual([
      { name: "core", lead: "max", members: ["max", "ada"], readable: true },
    ]);
    expect(JSON.stringify(data)).not.toMatch(/secret/);

    expect(
      action.safeParse({
        kind: "create-group",
        name: "--bad",
        lead: "max",
        members: ["ada"],
      }).success,
    ).toBe(false);
    expect(
      action.safeParse({
        kind: "create-group",
        name: "core",
        lead: "--bad",
        members: ["ada"],
      }).success,
    ).toBe(false);
    expect(
      action.safeParse({
        kind: "create-group",
        name: "core",
        lead: "max",
        members: ["--bad"],
      }).success,
    ).toBe(false);
    await expect(
      runPanel(cli.dir, "host", {
        kind: "create-group",
        name: "--bad",
        lead: "max",
        members: ["ada"],
      }),
    ).rejects.toThrow();
  } finally {
    if (original === undefined) delete process.env["GETTOMO_BIN"];
    else process.env["GETTOMO_BIN"] = original;
    cli.cleanup();
  }
});
