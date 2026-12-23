import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  cleanupLiveRun,
  connectPaseoCleanupClient,
  isOwnedLivePath,
  isWithinLiveDir,
  LiveTimingRecorder,
  liveRunPrefix,
  type PaseoCleanupClient,
  removeLiveRunDirectory,
  resolveLiveModels,
  sweepLiveLeftovers,
  validatePaseoUrl,
} from "./paseo-live-support.ts";
import { paseoLiveSweep, runPaseoLiveSweep } from "./paseo-live-sweep.ts";

const sandbox = mkdtempSync(join(realpathSync(tmpdir()), "gettomo-offline-"));
const tmpRoot = join(sandbox, "tmp");
const tempAlias = join(sandbox, "alias");
mkdirSync(tmpRoot);
const dir = join(tmpRoot, "gettomo-live-0123456789ab-foo");
const sibling = dir + "-extra";
const repo = join(import.meta.dir, "../../..");
mkdirSync(dir);
mkdirSync(sibling);
const file = join(tmpRoot, "gettomo-live-0123456789ab-file");
writeFileSync(file, "");
symlinkSync(tmpRoot, tempAlias);
symlinkSync(tmpRoot, join(sibling, "temp-root"));
symlinkSync(repo, join(dir, "escape"));
symlinkSync(join(tmpRoot, "missing"), join(dir, "dangling"));
symlinkSync(sibling, join(dir, "other-run"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

test("run names hash the run and scenario with a space separator", () => {
  expect(liveRunPrefix("hello", "world")).toBe("gettomo-live-b94d27b9934d-");
  expect(liveRunPrefix("hello", "smoke")).not.toBe(liveRunPrefix("hello", "world"));
});

test("ownership requires a canonical temp child and rejects directory escapes", () => {
  for (const path of [
    dir,
    dir + "/",
    join(dir, "missing", "child"),
    sibling,
    join(tempAlias, "gettomo-live-0123456789ab-foo"),
  ]) {
    expect(isOwnedLivePath(path, tmpRoot)).toBe(true);
  }
  for (const path of [
    "",
    "gettomo-live-0123456789ab-relative",
    dir + "\0",
    dir + "/../" + sibling.split("/").at(-1),
    tmpRoot,
    file,
    homedir(),
    repo,
    join(tmpRoot, "other", "gettomo-live-0123456789ab-hidden"),
    join(dir, "escape", "packages"),
    join(dir, "dangling", "child"),
    join(sibling, "temp-root", "gettomo-live-0123456789ab-foo"),
    join(tmpRoot, "gettomo-live-0123456789AB-uppercase"),
  ]) {
    expect(isOwnedLivePath(path, tmpRoot)).toBe(false);
  }
  expect(
    isOwnedLivePath(join(tmpdir(), "gettomo-live-0123456789ab-missing"), realpathSync(tmpdir())),
  ).toBe(true);
  expect(isWithinLiveDir(dir, dir, tmpRoot)).toBe(true);
  expect(isWithinLiveDir(join(dir, "worker"), dir, tmpRoot)).toBe(true);
  expect(isWithinLiveDir(sibling, dir, tmpRoot)).toBe(false);
  expect(isWithinLiveDir(join(dir, "other-run", "worker"), dir, tmpRoot)).toBe(false);
  expect(isWithinLiveDir(join(repo, "packages"), repo, tmpRoot)).toBe(false);
});

test("canonical membership accepts equivalent temp-root aliases", () => {
  const sameRun = join(tempAlias, "gettomo-live-0123456789ab-foo");
  expect(isWithinLiveDir(join(sameRun, "child"), dir, tmpRoot)).toBe(true);
  expect(isWithinLiveDir(join(dir, "child"), sameRun, tempAlias)).toBe(true);
  expect(isWithinLiveDir(sameRun + "-extra", dir, tempAlias)).toBe(false);
});

test.skipIf(process.platform !== "darwin")(
  "macOS /var and /private/var identify the same run",
  () => {
    const alias = "/var/tmp";
    const canonical = "/private/var/tmp";
    const name = liveRunPrefix("alias-test", "var") + "missing";
    expect(realpathSync(alias)).toBe(canonical);
    expect(isOwnedLivePath(join(alias, name), canonical)).toBe(true);
    expect(isWithinLiveDir(join(alias, name, "child"), join(canonical, name), canonical)).toBe(
      true,
    );
    expect(isWithinLiveDir(join(canonical, name, "child"), join(alias, name), alias)).toBe(true);
    expect(isWithinLiveDir(join(alias, name + "-extra"), join(canonical, name), canonical)).toBe(
      false,
    );
  },
);

test("local removal failure preserves the primary error and emits a sanitized warning", () => {
  const warnings: string[] = [];
  const failure = new Error("Primary assertion failure\nCLI timing trace");
  let caught: unknown;
  try {
    try {
      throw failure;
    } finally {
      removeLiveRunDirectory(dir, tmpRoot, {
        remove() {
          throw Object.assign(new Error("EACCES: " + dir), { code: "EACCES" });
        },
        warn: (message) => warnings.push(message),
      });
    }
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  expect(warnings).toEqual(["Could not remove the local Paseo live-test directory."]);
});

const ready = { enabled: true, status: "ready" };
const catalog = [
  { ...ready, id: "custom", models: [{ id: "model" }] },
  { ...ready, id: "claude", models: [{ id: "claude-haiku-5-5" }] },
  { ...ready, id: "codex", models: [{ id: "gpt-5.6-luna" }, { id: "gpt-6-luna" }] },
  { ...ready, id: "disabled", enabled: false, models: [{ id: "model" }] },
  { ...ready, id: "unready", status: "unavailable", models: [{ id: "model" }] },
];

test("model selection ranks ready models and validates explicit overrides", () => {
  expect(resolveLiveModels(catalog, {})).toEqual({
    lead: "codex/gpt-6-luna",
    worker: "codex/gpt-5.6-luna",
  });
  expect(resolveLiveModels(catalog, { GETTOMO_LIVE_WORKER_MODEL: "custom/model" })).toEqual({
    lead: "codex/gpt-6-luna",
    worker: "custom/model",
  });
  expect(
    resolveLiveModels(catalog, { GETTOMO_LIVE_LEAD_MODEL: "claude/claude-haiku-5-5" }),
  ).toEqual({
    lead: "claude/claude-haiku-5-5",
    worker: "codex/gpt-6-luna",
  });
  expect(resolveLiveModels(catalog.slice(0, 1), {})).toEqual({
    lead: "custom/model",
    worker: "custom/model",
  });
  for (const model of ["", "missing/model", "disabled/model", "unready/model"]) {
    expect(() => resolveLiveModels(catalog, { GETTOMO_LIVE_LEAD_MODEL: model })).toThrow(
      "GETTOMO_LIVE_LEAD_MODEL",
    );
    expect(() => resolveLiveModels(catalog, { GETTOMO_LIVE_WORKER_MODEL: model })).toThrow(
      "GETTOMO_LIVE_WORKER_MODEL",
    );
  }
  expect(() => resolveLiveModels(catalog.slice(-2), {})).toThrow("no ready models");
});

test("one override leaves the other role on a distinct ready model when possible", () => {
  const preferred = "codex/gpt-6-luna";
  const alternative = "codex/gpt-5.6-luna";
  expect(resolveLiveModels(catalog, { GETTOMO_LIVE_LEAD_MODEL: preferred })).toEqual({
    lead: preferred,
    worker: alternative,
  });
  expect(resolveLiveModels(catalog, { GETTOMO_LIVE_WORKER_MODEL: preferred })).toEqual({
    lead: alternative,
    worker: preferred,
  });
  expect(
    resolveLiveModels(catalog.slice(0, 1), { GETTOMO_LIVE_WORKER_MODEL: "custom/model" }),
  ).toEqual({
    lead: "custom/model",
    worker: "custom/model",
  });
});

test("failure traces order overlapping CLI calls and redact sensitive argv", async () => {
  const timing = new LiveTimingRecorder(["private-fixture-value"]);
  const first = Promise.withResolvers<{ status: number }>();
  const step = timing.time(
    "init",
    [join(homedir(), "private"), "--token", "hidden-value"],
    () => first.promise,
  );
  await timing.time(
    "models",
    ["wss://user:password@host/path?token=abc", "private-fixture-value", "--api-key=hidden-key"],
    async () => ({ status: 2 }),
  );
  first.resolve({ status: 0 });
  await step;
  await expect(
    timing.time("resume", [], async () => {
      throw new Error("untrusted output");
    }),
  ).rejects.toThrow("resume");
  const trace = timing.formatFailureTrace();
  expect(trace).toMatch(
    /1 init .* \d+ms exit=0\n2 models .* \d+ms exit=2\n3 resume .*exit=unknown invocation failed/u,
  );
  expect(trace).toContain("[REDACTED]");
  for (const secret of [
    homedir(),
    "password",
    "hidden-value",
    "hidden-key",
    "private-fixture-value",
    "untrusted output",
  ]) {
    expect(trace).not.toContain(secret);
  }
});

type Agent = Awaited<ReturnType<PaseoCleanupClient["listAgents"]>>["entries"][number];
type Workspace = Awaited<ReturnType<PaseoCleanupClient["listWorkspaces"]>>["entries"][number];
const agent = (id: string, cwd = dir, rest: Partial<Agent> = {}): Agent => ({
  id,
  cwd,
  workspaceId: null,
  archivedAt: null,
  ...rest,
});
const workspace = (id: string, directory = dir, rest: Partial<Workspace> = {}): Workspace => ({
  id,
  directory,
  ...rest,
});

function fixture(overrides: Partial<PaseoCleanupClient> = {}) {
  const calls: string[] = [];
  const client: PaseoCleanupClient = {
    listAgents: async () => ({ entries: [], hasMore: false, totalCount: 0 }),
    listWorkspaces: async () => ({ entries: [], hasMore: false }),
    async archiveAgent(id) {
      calls.push("agent " + id);
      return overrides.archiveAgent ? overrides.archiveAgent(id) : "archived";
    },
    async archiveWorkspace(id) {
      calls.push("workspace " + id);
      return overrides.archiveWorkspace ? overrides.archiveWorkspace(id) : "archived";
    },
    async close() {
      calls.push("close");
    },
    ...(overrides.listAgents ? { listAgents: overrides.listAgents } : {}),
    ...(overrides.listWorkspaces ? { listWorkspaces: overrides.listWorkspaces } : {}),
  };
  return { calls, client };
}

test("cleanup refuses unowned runs before listing or mutating", async () => {
  const { client, calls } = fixture({
    listAgents: async () => {
      calls.push("listed");
      return { entries: [agent("owned")], hasMore: false };
    },
  });
  const result = await cleanupLiveRun(client, { dir: repo, tmpRoot, agentIds: ["owned"] });
  expect(calls).toEqual([]);
  expect(result.warnings).toHaveLength(1);
});

test("cleanup paginates agents and workspaces and isolates individual archive failures", async () => {
  const { client, calls } = fixture({
    listAgents: async (cursor) =>
      cursor === "next"
        ? {
            entries: [
              agent("good"),
              agent("already-archived", dir, { archivedAt: "2026-12-23T08:00:00Z" }),
            ],
            hasMore: false,
            totalCount: 5,
          }
        : {
            entries: [
              agent("broken", dir, { workspaceId: "another-workspace" }),
              agent("gone"),
              agent("foreign-id", sibling, { workspaceId: "protected" }),
            ],
            hasMore: true,
            totalCount: 5,
            nextCursor: "next",
          },
    listWorkspaces: async (cursor) =>
      cursor === "next"
        ? {
            entries: [workspace("good", join(dir, "worker")), workspace("foreign", repo)],
            hasMore: false,
            totalCount: 5,
          }
        : {
            entries: [workspace("gone"), workspace("protected"), workspace("sibling", sibling)],
            hasMore: true,
            totalCount: 5,
            nextCursor: "next",
          },
    async archiveAgent(id) {
      if (id === "broken") throw new Error("wss://user:secret@example");
      if (id === "gone") throw new Error("Agent not found");
      return "archived";
    },
    async archiveWorkspace(id) {
      return id === "gone" ? "gone" : "archived";
    },
  });
  const result = await cleanupLiveRun(client, { dir, tmpRoot, agentIds: ["foreign-id"] });
  expect(calls).toEqual([
    "agent broken",
    "agent gone",
    "agent good",
    "workspace gone",
    "workspace good",
  ]);
  expect(result).toMatchObject({ archivedAgents: 1, archivedWorkspaces: 1, gone: 2 });
  expect(result.warnings).toHaveLength(2);
  expect(result.warnings.join(" ")).not.toContain("secret");
});

const now = new Date("2026-12-23T12:00:00Z");
const old = "2026-12-23T09:59:59Z";
const boundary = "2026-12-23T10:00:00Z";

const ownedAgent = agent("owned", dir, { updatedAt: old });
const ownedWorkspace = workspace("owned", dir, { updatedAt: old });

async function expectNoArchiveThroughAlias(rootAlias: string) {
  expect(realpathSync(rootAlias)).toBe(tmpRoot);
  const escaped = join(rootAlias, basename(sibling), "temp-root", basename(dir));
  expect(realpathSync(escaped)).toBe(dir);
  expect(isOwnedLivePath(escaped, tmpRoot)).toBe(false);
  expect(isWithinLiveDir(escaped, dir, tmpRoot)).toBe(false);
  const { client, calls } = fixture({
    listAgents: async () => ({ entries: [{ ...ownedAgent, cwd: escaped }], hasMore: false }),
    listWorkspaces: async () => ({
      entries: [{ ...ownedWorkspace, directory: escaped }],
      hasMore: false,
    }),
  });
  for (const result of [
    await cleanupLiveRun(client, { dir, tmpRoot }),
    await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
  ]) {
    expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0 });
  }
  expect(calls).toEqual([]);
}

test("a sibling symlink cannot restart ownership through a temp-root alias", async () => {
  await expectNoArchiveThroughAlias(tempAlias);
});

test.skipIf(process.platform !== "darwin" || !tmpRoot.startsWith("/private/var/"))(
  "a sibling symlink cannot restart ownership through the macOS /var alias",
  async () => {
    await expectNoArchiveThroughAlias(tmpRoot.slice("/private".length));
  },
);

test.each([
  { label: "sibling alias", cwd: join(tempAlias, basename(sibling), "temp-root", basename(dir)) },
  { label: "dangling symlink", cwd: join(dir, "dangling") },
])("an unassigned agent with a $label protects a canonical workspace", async ({ cwd }) => {
  expect(isOwnedLivePath(cwd, tmpRoot)).toBe(false);
  const { client, calls } = fixture({
    listAgents: async () => ({
      entries: [{ ...ownedAgent, cwd, workspaceId: null }],
      hasMore: false,
      totalCount: 1,
    }),
    listWorkspaces: async () => ({ entries: [ownedWorkspace], hasMore: false }),
  });
  for (const result of [
    await cleanupLiveRun(client, { dir, tmpRoot }),
    await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
  ]) {
    expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0 });
    expect(result.warnings.join(" ")).toContain("its agents could not all be safely archived");
  }
  expect(calls).toEqual([]);
});

test("a missing agent count prevents workspace archival while eligible agents can be archived", async () => {
  const { client, calls } = fixture({
    listAgents: async () => ({ entries: [ownedAgent], hasMore: false }),
    listWorkspaces: async () => ({ entries: [ownedWorkspace], hasMore: false }),
  });
  for (const result of [
    await cleanupLiveRun(client, { dir, tmpRoot }),
    await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
  ]) {
    expect(result).toMatchObject({ archivedAgents: 1, archivedWorkspaces: 0 });
    expect(result.warnings.join(" ")).toContain("agent listing had no verified total count");
  }
  expect(calls).toEqual(["agent owned", "agent owned"]);
});

async function cleanupSdkFixture({
  sdkWarning,
  workspaceArchivedAt = old,
}: {
  sdkWarning?: "fetch_agents_response" | "fetch_workspaces_response";
  workspaceArchivedAt?: string | null;
}) {
  const calls: string[] = [];
  const client = await connectPaseoCleanupClient("ws://example.test/ws", ({ logger }) => {
    const warn = (msgType: typeof sdkWarning) => {
      if (sdkWarning && sdkWarning === msgType) {
        logger?.warn(
          { msgType, skipped: ["message.payload.entries.1.agent.status"] },
          "Skipped message elements this client does not recognize",
        );
      }
    };
    return {
      connect: async () => undefined,
      close: async () => undefined,
      agents: {
        async list() {
          warn("fetch_agents_response");
          const entries = sdkWarning
            ? [{ agent: { ...ownedAgent, workspaceId: undefined, createdAt: old, updatedAt: old } }]
            : [];
          return {
            entries,
            pageInfo: {
              nextCursor: null,
              prevCursor: null,
              hasMore: false,
              totalCount: entries.length,
            },
          };
        },
        ref(id) {
          return {
            async archive() {
              calls.push("agent " + id);
              return { archivedAt: old };
            },
          };
        },
      },
      workspaces: {
        async list() {
          warn("fetch_workspaces_response");
          return {
            entries: [
              {
                id: ownedWorkspace.id,
                workspaceDirectory: dir,
                status: "done",
                archivingAt: null,
                updatedAt: old,
              },
            ],
            pageInfo: { nextCursor: null, prevCursor: null, hasMore: false, totalCount: 1 },
          };
        },
        async archive(id) {
          calls.push("workspace " + id);
          return { archivedAt: workspaceArchivedAt, error: null };
        },
      },
    };
  });
  return { client, calls };
}

test.each(["fetch_agents_response", "fetch_workspaces_response"] as const)(
  "an SDK unknown-enum pruning warning on %s prevents all archives even if counts match",
  async (sdkWarning) => {
    for (const mode of ["cleanup", "delete"] as const) {
      const { client, calls } = await cleanupSdkFixture({ sdkWarning });
      const result =
        mode === "cleanup"
          ? await cleanupLiveRun(client, { dir, tmpRoot })
          : await sweepLiveLeftovers(client, { mode, now, tmpRoot });
      expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0 });
      expect(result.warnings.join(" ")).toContain("SDK reported skipped or invalid entries");
      expect(calls).toEqual([]);
    }
  },
);

test.each(["invalid", null])(
  "workspace archive acknowledgement %j is not counted as success",
  async (workspaceArchivedAt) => {
    const { client, calls } = await cleanupSdkFixture({ workspaceArchivedAt });
    for (const result of [
      await cleanupLiveRun(client, { dir, tmpRoot }),
      await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
    ]) {
      expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0, gone: 0 });
      expect(result.warnings).toEqual(["Could not archive a Paseo workspace."]);
    }
    expect(calls).toEqual(["workspace owned", "workspace owned"]);
  },
);

test.each([
  {
    label: "repeated agent cursor",
    warning: "repeated cursor",
    lists: {
      listAgents: async () => ({ entries: [ownedAgent], hasMore: true, nextCursor: "repeat" }),
    },
  },
  {
    label: "workspace page cap",
    warning: "50 pages",
    lists: {
      listWorkspaces: async (cursor?: string) => {
        const page = Number(cursor ?? 0) + 1;
        return { entries: [ownedWorkspace], hasMore: page <= 50, nextCursor: String(page) };
      },
    },
  },
  {
    label: "conflicting agent directory",
    warning: "conflicting entries",
    lists: {
      listAgents: async (cursor?: string) =>
        cursor
          ? { entries: [ownedAgent], hasMore: false }
          : { entries: [{ ...ownedAgent, cwd: repo }], hasMore: true, nextCursor: "next" },
    },
  },
  {
    label: "conflicting agent workspace",
    warning: "conflicting entries",
    lists: {
      listAgents: async () => ({
        entries: [ownedAgent, { ...ownedAgent, workspaceId: "different" }],
        hasMore: false,
      }),
    },
  },
  {
    label: "conflicting workspace directory",
    warning: "conflicting entries",
    lists: {
      listWorkspaces: async () => ({
        entries: [ownedWorkspace, { ...ownedWorkspace, directory: repo }],
        hasMore: false,
      }),
    },
  },
  {
    label: "agent total count mismatch",
    warning: "did not match its reported total count",
    lists: { listAgents: async () => ({ entries: [], hasMore: false, totalCount: 1 }) },
  },
  {
    label: "workspace total count mismatch",
    warning: "did not match its reported total count",
    lists: { listWorkspaces: async () => ({ entries: [], hasMore: false, totalCount: 1 }) },
  },
  {
    label: "invalid total count",
    warning: "invalid or inconsistent total count",
    lists: { listAgents: async () => ({ entries: [ownedAgent], hasMore: false, totalCount: -1 }) },
  },
  {
    label: "changing total count",
    warning: "invalid or inconsistent total count",
    lists: {
      listAgents: async (cursor?: string) =>
        cursor
          ? { entries: [ownedAgent], hasMore: false, totalCount: 1 }
          : { entries: [], hasMore: true, nextCursor: "next", totalCount: 2 },
    },
  },
  {
    label: "total count omitted on a later page",
    warning: "invalid or inconsistent total count",
    lists: {
      listWorkspaces: async (cursor?: string) =>
        cursor
          ? { entries: [ownedWorkspace], hasMore: false }
          : { entries: [], hasMore: true, nextCursor: "next", totalCount: 1 },
    },
  },
  {
    label: "workspace listing failure",
    warning: "Could not list Paseo workspaces",
    lists: {
      listWorkspaces: async () => {
        throw new Error("secret connector details");
      },
    },
  },
])("$label blocks all destructive calls in cleanup and sweep", async ({ warning, lists }) => {
  const { client, calls } = fixture({
    listAgents: async () => ({ entries: [ownedAgent], hasMore: false }),
    listWorkspaces: async () => ({ entries: [ownedWorkspace], hasMore: false }),
    ...lists,
  });
  const cleanup = await cleanupLiveRun(client, { dir, tmpRoot });
  const deleteSweep = await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot });
  for (const result of [cleanup, deleteSweep]) {
    expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0, gone: 0 });
    expect(result.warnings.join(" ")).toContain(warning);
    expect(result.warnings.join(" ")).not.toContain("secret");
  }
  expect(calls).toEqual([]);
});

test("foreign and fresh background agents protect their workspaces", async () => {
  const foreign = {
    ...agent("foreign-bg", repo, { workspaceId: "owned", updatedAt: old }),
    background: true,
  };
  const fresh = {
    ...agent("fresh-bg", dir, { workspaceId: "owned", updatedAt: boundary }),
    background: true,
  };
  const protectedWorkspace = workspace("owned", dir, { updatedAt: old });
  const workspaces = async () => ({ entries: [protectedWorkspace], hasMore: false });
  const cleanup = fixture({
    listAgents: async () => ({ entries: [foreign], hasMore: false, totalCount: 1 }),
    listWorkspaces: workspaces,
  });
  expect((await cleanupLiveRun(cleanup.client, { dir, tmpRoot })).warnings).toHaveLength(1);
  expect(cleanup.calls).toEqual([]);

  for (const entry of [foreign, fresh]) {
    const sweep = fixture({
      listAgents: async () => ({ entries: [entry], hasMore: false, totalCount: 1 }),
      listWorkspaces: workspaces,
    });
    const result = await sweepLiveLeftovers(sweep.client, { mode: "delete", now, tmpRoot });
    expect(result.warnings).toHaveLength(1);
    expect(sweep.calls).toEqual([]);
  }
});

test.each([ownedWorkspace.id, null])(
  "an unrelated not-found error protects workspace membership %s",
  async (workspaceId) => {
    const { client, calls } = fixture({
      listAgents: async () => ({
        entries: [{ ...ownedAgent, workspaceId }],
        hasMore: false,
        totalCount: 1,
      }),
      listWorkspaces: async () => ({ entries: [ownedWorkspace], hasMore: false }),
      archiveAgent: async () => {
        throw new Error("Required service not found");
      },
    });
    for (const result of [
      await cleanupLiveRun(client, { dir, tmpRoot }),
      await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
    ]) {
      expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0, gone: 0 });
      expect(result.warnings).toContain("Could not archive a Paseo agent.");
      expect(result.warnings.join(" ")).not.toContain("Required service");
    }
    expect(calls).toEqual(["agent owned", "agent owned"]);
  },
);

test.each(["", "invalid", "2026-02-30T00:00:00Z"])(
  "a malformed archivedAt (%j) cannot hide a foreign agent from workspace protection",
  async (archivedAt) => {
    const { client, calls } = fixture({
      listAgents: async () => ({
        entries: [{ ...ownedAgent, workspaceId: ownedWorkspace.id, cwd: repo, archivedAt }],
        hasMore: false,
        totalCount: 1,
      }),
      listWorkspaces: async () => ({ entries: [ownedWorkspace], hasMore: false }),
    });
    for (const result of [
      await cleanupLiveRun(client, { dir, tmpRoot }),
      await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
    ]) {
      expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0, gone: 0 });
      expect(result.warnings.join(" ")).toContain("its agents could not all be safely archived");
    }
    expect(calls).toEqual([]);
  },
);

test.each([
  { message: "Agent owned already archived", code: "workspace_already_archived" },
  { message: "already archived", code: undefined },
])(
  "an ambiguous or mismatched archive error keeps the workspace protected",
  async ({ message, code }) => {
    const { client, calls } = fixture({
      listAgents: async () => ({
        entries: [{ ...ownedAgent, workspaceId: ownedWorkspace.id }],
        hasMore: false,
        totalCount: 1,
      }),
      listWorkspaces: async () => ({ entries: [ownedWorkspace], hasMore: false }),
      async archiveAgent() {
        throw Object.assign(new Error(message), { code });
      },
    });
    for (const result of [
      await cleanupLiveRun(client, { dir, tmpRoot }),
      await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot }),
    ]) {
      expect(result).toMatchObject({ archivedAgents: 0, archivedWorkspaces: 0, gone: 0 });
      expect(result.warnings).toContain("Could not archive a Paseo agent.");
    }
    expect(calls).toEqual(["agent owned", "agent owned"]);
  },
);

test("sweep skips malformed, rolled-over, or timezone-less timestamps", async () => {
  const invalid = [
    "0",
    "2025",
    "2026-02-30T00:00:00Z",
    "2026-02-28T00:00:00",
    "2025-02-29T00:00:00Z",
    "2026-00-01T00:00:00Z",
    "2026-01-00T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:60:00Z",
    "2026-01-01T00:00:60Z",
    "2026-01-01T00:00:00+24:00",
    "2026-01-01T00:00:00-01:60",
    "2026-01-01T00:00:00Z\n",
  ];
  const { client, calls } = fixture({
    listAgents: async () => ({
      entries: invalid.map((updatedAt, i) => agent(String(i), dir, { updatedAt })),
      hasMore: false,
    }),
    listWorkspaces: async () => ({
      entries: invalid.map((createdAt, i) => workspace(String(i), dir, { createdAt })),
      hasMore: false,
    }),
  });
  const result = await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot });
  expect(result.candidates).toEqual({ agents: [], workspaces: [] });
  expect(calls).toEqual([]);
});

test("sweep lists without mutation and deletes only owned, strictly stale entries", async () => {
  const { client, calls } = fixture({
    listAgents: async () => ({
      entries: [
        agent("stale", dir, { updatedAt: "2026-12-23T10:59:59.123456789+01:00" }),
        agent("boundary", dir, { updatedAt: boundary }),
        agent("unknown"),
        agent("invalid", dir, { createdAt: old, updatedAt: "invalid date" }),
        agent("foreign", repo, { updatedAt: old }),
        agent("recent", dir, {
          createdAt: old,
          updatedAt: now.toISOString(),
          workspaceId: "recent-agent",
        }),
      ],
      hasMore: false,
      totalCount: 6,
    }),
    listWorkspaces: async () => ({
      entries: [
        workspace("stale", sibling, { createdAt: old, updatedAt: null }),
        workspace("recent-agent", dir, { updatedAt: old }),
        workspace("foreign", homedir(), { updatedAt: old }),
        workspace("bad-date", dir, { updatedAt: "?" }),
        workspace("unknown"),
      ],
      hasMore: false,
    }),
  });
  const listed = await sweepLiveLeftovers(client, { mode: "list", now, tmpRoot });
  expect(listed.candidates.agents.map(({ id }) => id)).toEqual(["stale"]);
  expect(listed.candidates.workspaces.map(({ id }) => id)).toEqual(["stale"]);
  expect(calls).toEqual([]);
  await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot, maxAgeMs: 3 * 60 * 60 * 1000 });
  expect(calls).toEqual([]);
  const deleted = await sweepLiveLeftovers(client, { mode: "delete", now, tmpRoot });
  expect(deleted).toMatchObject({ archivedAgents: 1, archivedWorkspaces: 1, gone: 0 });
  expect(calls).toEqual(["agent stale", "workspace stale"]);
});

test("sweep CLI validates before connecting and only archives in explicit delete mode", async () => {
  const env = { GETTOMO_LIVE_PASEO_URL: "wss://example.test/ws" };
  const run = join(realpathSync(tmpdir()), "gettomo-live-0123456789ab-sweep-fixture");
  const { client, calls } = fixture({
    listAgents: async () => ({
      entries: [agent("stale", run, { createdAt: old })],
      hasMore: false,
    }),
  });
  const deps = {
    connect: async () => {
      calls.push("connect");
      return client;
    },
    now: () => now,
  };
  await expect(paseoLiveSweep({}, deps)).rejects.toThrow("GETTOMO_LIVE_PASEO_URL is required");
  for (const value of ["DELETE", ""]) {
    await expect(paseoLiveSweep({ ...env, GETTOMO_LIVE_SWEEP: value }, deps)).rejects.toThrow(
      "must be list or delete",
    );
  }
  await expect(
    paseoLiveSweep({ GETTOMO_LIVE_PASEO_URL: "https://user:secret@example.test" }, deps),
  ).rejects.toThrow("valid ws:// or wss://");
  expect(calls).toEqual([]);
  for (const invalid of [
    "ws:///",
    "ws://example.test/ws#",
    "ws://example.test/ws#fragment",
    "ws://user:secret@example.test/ws",
    "ws://user@example.test/ws",
    "ws://@example.test/ws",
  ])
    expect(() => validatePaseoUrl(invalid)).toThrow("GETTOMO_LIVE_PASEO_URL");
  expect(validatePaseoUrl(env.GETTOMO_LIVE_PASEO_URL)).toBe(env.GETTOMO_LIVE_PASEO_URL);
  expect((await paseoLiveSweep(env, deps)).mode).toBe("list");
  expect(calls).toEqual(["connect", "close"]);
  expect((await paseoLiveSweep({ ...env, GETTOMO_LIVE_SWEEP: "delete" }, deps)).mode).toBe(
    "delete",
  );
  expect(calls).toEqual(["connect", "close", "connect", "agent stale", "close"]);
});

test("sweep CLI does not print raw connector errors", async () => {
  const lines: string[] = [];
  const status = await runPaseoLiveSweep(
    { GETTOMO_LIVE_PASEO_URL: "ws://example.test/ws" },
    {
      connect: async () => {
        throw new Error("Failed to connect to ws://user:secret@127.0.0.1:6767/ws");
      },
    },
    {
      log: (message) => lines.push(message),
      error: (message) => lines.push(message),
    },
  );
  expect(status).toBe(1);
  expect(lines).toEqual(["Paseo sweep failed."]);
  expect(lines.join(" ")).not.toContain("user:secret");
});
