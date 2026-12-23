import { createHash } from "node:crypto";
import { lstatSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createPaseoClient,
  type PaseoAgentListOptions,
  type PaseoAgentListResult,
  type PaseoClient,
  type PaseoClientConfig,
  type PaseoWorkspaceArchiveResult,
  type PaseoWorkspaceListOptions,
  type PaseoWorkspaceListResult,
} from "@getpaseo/client";

export const LIVE_DIR_PREFIX = "gettomo-live-";
export const LIVE_DIR_PATTERN = /^gettomo-live-[0-9a-f]{12}-/u;

export function liveRunPrefix(runId: string, scenario: string): string {
  return (
    LIVE_DIR_PREFIX +
    createHash("sha256")
      .update(runId + " " + scenario)
      .digest("hex")
      .slice(0, 12) +
    "-"
  );
}

const absolute = (path: string) =>
  isAbsolute(path) && !path.includes("\0") && !path.split(sep).includes("..");

// A leftover may have lost its local directory. Resolve its deepest existing
// ancestor, but refuse dangling symlinks and errors other than missing entries.
function canonicalPath(path: string): string {
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(path);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      missing.unshift(basename(path));
      path = dirname(path);
      continue;
    }
    const resolved = realpathSync(path);
    if (!statSync(resolved).isDirectory()) throw new Error("Expected a directory.");
    return join(resolved, ...missing);
  }
}

const within = (candidate: string, dir: string) =>
  candidate === dir || candidate.startsWith(dir + sep);

function ownedPath(candidate: string, tmpRoot: string): string | undefined {
  if (!absolute(candidate) || !absolute(tmpRoot)) return;
  try {
    const root = realpathSync(tmpRoot);
    if (!statSync(root).isDirectory()) return;
    const path = resolve(candidate);
    const resolved = canonicalPath(path);
    if (resolved === root || !within(resolved, root)) return;
    const child = relative(root, resolved).split(sep)[0];
    if (!child || !LIVE_DIR_PATTERN.test(child)) return;
    // The outermost spelling of the temp root owns the next path segment.
    // A symlink deeper in a sibling cannot restart that ownership check.
    const parents: string[] = [];
    for (let parent = dirname(path); ; parent = dirname(parent)) {
      parents.push(parent);
      if (parent === dirname(parent)) break;
    }
    for (const parent of parents.toReversed()) {
      if (realpathSync(parent) === root) {
        return relative(parent, path).split(sep)[0] === child ? resolved : undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function isOwnedLivePath(candidatePath: string, tmpRoot: string): boolean {
  return ownedPath(candidatePath, tmpRoot) !== undefined;
}

export function isWithinLiveDir(candidatePath: string, runDir: string, tmpRoot: string): boolean {
  const run = ownedPath(runDir, tmpRoot);
  const candidate = ownedPath(candidatePath, tmpRoot);
  return run !== undefined && candidate !== undefined && within(candidate, run);
}

export function removeLiveRunDirectory(
  dir: string,
  tmpRoot: string,
  { remove = rmSync, warn = console.warn } = {},
): void {
  if (!isOwnedLivePath(dir, tmpRoot)) return;
  try {
    remove(dir, { recursive: true, force: true });
  } catch {
    warn("Could not remove the local Paseo live-test directory.");
  }
}

export type LiveEnv = Readonly<Record<string, string | undefined>>;

const fastModels = [
  "codex/gpt-6-luna",
  "codex/gpt-5.6-luna",
  "codex/gpt-6.2-sol",
  "claude/claude-haiku-5-5",
  "claude/claude-haiku-4-5",
  "claude/claude-sonnet-5-5",
  "claude/claude-opus-5-5",
];

interface ModelProvider {
  id: string;
  enabled: boolean;
  status: string;
  models: readonly { id: string }[];
}

export function resolveLiveModels(catalog: readonly ModelProvider[], env: LiveEnv) {
  const ready = new Set(
    catalog
      .filter((provider) => provider.enabled && provider.status === "ready")
      .flatMap(({ id, models }) => models.map((model) => id + "/" + model.id)),
  );
  const override = (key: string) => {
    const value = env[key];
    if (value !== undefined && !ready.has(value)) {
      throw new Error(
        key + " must name an available, ready provider/model from gettomo models --json.",
      );
    }
    return value;
  };
  const lead = override("GETTOMO_LIVE_LEAD_MODEL");
  const worker = override("GETTOMO_LIVE_WORKER_MODEL");
  const ranked = [...new Set([...fastModels.filter((model) => ready.has(model)), ...ready])];
  const first = ranked[0];
  if (!first)
    throw new Error("gettomo models --json reported no ready models for Paseo live tests.");
  return {
    lead: lead ?? ranked.find((model) => model !== worker) ?? first,
    worker: worker ?? ranked.find((model) => model !== (lead ?? first)) ?? first,
  };
}

function redact(text: string, secrets: readonly string[]) {
  const values = secrets.filter(Boolean).toSorted((a, b) => b.length - a.length);
  return (
    values.length
      ? text.replace(new RegExp(values.map(RegExp.escape).join("|"), "gu"), "[REDACTED]")
      : text
  )
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/giu, "[REDACTED URL]")
    .replace(/\b(?:Bearer\s+\S+|(?:sk-|xox[baprs]-|gh[pousr]_)[\w-]+)/giu, "[REDACTED]")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
}

interface Timing {
  sequence: number;
  step: string;
  argv: readonly string[];
  durationMs: number;
  exitCode: number | null;
  note?: string;
}

export class LiveTimingRecorder {
  private readonly entries: Timing[] = [];
  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[] = []) {
    this.secrets = [homedir(), process.env["HOME"] ?? "", ...secrets];
  }

  sanitize(value: string) {
    return redact(value, this.secrets);
  }

  async time<T extends { status: number | null }>(
    step: string,
    argv: readonly string[],
    invoke: () => Promise<T>,
  ): Promise<T> {
    const entry: Timing = {
      sequence: this.entries.length + 1,
      step: this.sanitize(step),
      argv: argv.map((arg, index) => {
        const flag =
          /^(--?(?:[\w-]+[-_])?(?:token|password|secret|api[-_]key|authorization))(?:=|$)/iu;
        if (flag.test(arg) && arg.includes("=")) return arg.split("=")[0] + "=[REDACTED]";
        if (index > 0 && flag.test(argv[index - 1] ?? "") && !argv[index - 1]?.includes("="))
          return "[REDACTED]";
        return this.sanitize(arg);
      }),
      durationMs: 0,
      exitCode: null,
    };
    this.entries.push(entry);
    const start = performance.now();
    try {
      const result = await invoke();
      entry.exitCode = result.status;
      return result;
    } catch {
      entry.note = "invocation failed";
      throw new Error("gettomo invocation failed during " + entry.step);
    } finally {
      entry.durationMs = Math.round(performance.now() - start);
    }
  }

  formatFailureTrace() {
    return [
      "CLI timing trace",
      ...this.entries.map(
        ({ sequence, step, argv, durationMs, exitCode, note }) =>
          `${sequence} ${step} ${JSON.stringify(argv)} ${durationMs}ms exit=${exitCode ?? "unknown"}${note ? " " + note : ""}`,
      ),
    ].join("\n");
  }
}

interface DatedEntry {
  id: string;
  createdAt?: string | null | undefined;
  updatedAt?: string | null | undefined;
}

interface Agent extends DatedEntry {
  cwd: string;
  workspaceId: string | null;
  archivedAt: string | null;
}

interface Workspace extends DatedEntry {
  directory: string | null;
  status?: string | null;
}

interface Page<T> {
  entries: readonly T[];
  nextCursor?: string;
  hasMore: boolean;
  totalCount?: number;
  incomplete?: boolean;
}

type ArchiveResult = "archived" | "gone";

export interface PaseoCleanupClient {
  listAgents(cursor?: string): Promise<Page<Agent>>;
  listWorkspaces(cursor?: string): Promise<Page<Workspace>>;
  archiveAgent(id: string): Promise<ArchiveResult>;
  archiveWorkspace(id: string): Promise<ArchiveResult>;
  close(): Promise<void>;
}

export function validatePaseoUrl(url: string): string {
  if (/^wss?:\/\/[^/\s]/iu.test(url) && !/[#\p{Cc}\s\\]/u.test(url)) {
    const parsed = URL.parse(url);
    if (
      parsed?.hostname &&
      !parsed.username &&
      !parsed.password &&
      !url.split("/")[2]?.includes("@")
    )
      return url;
  }
  throw new Error("GETTOMO_LIVE_PASEO_URL must be a valid ws:// or wss:// URL.");
}

type Entity = "agent" | "workspace";

function entityGone(entity: Entity, id: string, error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && error.code !== undefined) {
    return error.code === entity + "_not_found" || error.code === entity + "_already_archived";
  }
  const message = error instanceof Error ? error.message : error;
  if (typeof message !== "string") return false;
  const identifier = RegExp.escape(id);
  const explicit = new RegExp(
    `^(?:${entity} (?:${identifier} )?(?:not found|(?:is )?already archived)|no such ${entity}(?: ${identifier})?|${entity}_(?:not_found|already_archived))[.!]?$`,
    "iu",
  );
  return explicit.test(message.trim());
}

const paging = (cursor?: string) => ({ limit: 200, ...(cursor ? { cursor } : {}) });

type CleanupSdk = Pick<PaseoClient, "connect" | "close"> & {
  agents: {
    list(options: PaseoAgentListOptions): Promise<{
      entries: readonly {
        agent: Pick<PaseoAgentListResult["entries"][number]["agent"], keyof Agent>;
      }[];
      pageInfo: PaseoAgentListResult["pageInfo"];
    }>;
    ref(id: string): Pick<ReturnType<PaseoClient["agents"]["ref"]>, "archive">;
  };
  workspaces: {
    list(options: PaseoWorkspaceListOptions): Promise<{
      entries: readonly Pick<
        PaseoWorkspaceListResult["entries"][number],
        "id" | "workspaceDirectory" | "archivingAt" | "status" | "createdAt" | "updatedAt"
      >[];
      pageInfo: PaseoWorkspaceListResult["pageInfo"];
    }>;
    archive(id: string): Promise<Pick<PaseoWorkspaceArchiveResult, "archivedAt" | "error">>;
  };
};

function page<T>(
  entries: readonly T[],
  info: { nextCursor: string | null; hasMore: boolean; totalCount?: number | undefined },
  incomplete: boolean,
): Page<T> {
  return {
    entries,
    incomplete,
    hasMore: info.hasMore,
    ...(info.nextCursor ? { nextCursor: info.nextCursor } : {}),
    ...(info.totalCount !== undefined ? { totalCount: info.totalCount } : {}),
  };
}

const ignoreSdkLog = () => undefined;

export async function connectPaseoCleanupClient(
  url: string,
  create: (config: PaseoClientConfig) => CleanupSdk = createPaseoClient,
): Promise<PaseoCleanupClient> {
  let incompleteDirectory = false;
  const client = create({
    url: validatePaseoUrl(url),
    reconnect: { enabled: false },
    connectTimeoutMs: 5_000,
    logger: {
      debug: ignoreSdkLog,
      info: ignoreSdkLog,
      error: ignoreSdkLog,
      warn(details) {
        // The SDK reports skipped elements and validation failures before
        // settling directory requests, with the response type in msgType.
        if (
          "msgType" in details &&
          (details.msgType === "fetch_agents_response" ||
            details.msgType === "fetch_workspaces_response")
        ) {
          incompleteDirectory = true;
        }
      },
    },
  });
  try {
    await client.connect();
  } catch {
    await client.close().catch(() => undefined);
    throw new Error("Could not connect to Paseo for live cleanup.");
  }
  let closing: Promise<void> | undefined;
  return {
    async listAgents(cursor) {
      const { entries, pageInfo } = await client.agents.list({
        scope: "active",
        includeBackground: true,
        page: paging(cursor),
      });
      return page(
        entries.map(({ agent }) => ({
          id: agent.id,
          cwd: agent.cwd,
          workspaceId: agent.workspaceId ?? null,
          archivedAt: agent.archivedAt ?? null,
          createdAt: agent.createdAt,
          updatedAt: agent.updatedAt,
        })),
        pageInfo,
        incompleteDirectory,
      );
    },
    async listWorkspaces(cursor) {
      const { entries, pageInfo } = await client.workspaces.list({
        page: paging(cursor),
        includeBackground: true,
      });
      return page(
        entries.map((workspace) => ({
          id: workspace.id,
          directory: workspace.workspaceDirectory || null,
          status: workspace.archivingAt ? "archiving" : workspace.status,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        })),
        pageInfo,
        incompleteDirectory,
      );
    },
    async archiveAgent(id) {
      try {
        const result = await client.agents.ref(id).archive();
        if (confirmedArchive(result.archivedAt)) return "archived";
        throw new Error("Paseo did not confirm the agent archive.");
      } catch (error) {
        if (entityGone("agent", id, error)) return "gone";
        throw error;
      }
    },
    async archiveWorkspace(id) {
      const result = await client.workspaces.archive(id);
      if (confirmedArchive(result.archivedAt)) return "archived";
      if (entityGone("workspace", id, result.error)) return "gone";
      throw new Error("Paseo refused to archive the workspace.");
    },
    close: () =>
      (closing ??= client.close().catch(() => {
        throw new Error("Could not close the Paseo cleanup connection.");
      })),
  };
}

function report() {
  return { archivedAgents: 0, archivedWorkspaces: 0, gone: 0, warnings: [] as string[] };
}

async function collect<T extends DatedEntry>(
  kind: string,
  list: (cursor?: string) => Promise<Page<T>>,
  warnings: string[],
  conflicts: (previous: T, current: T) => boolean,
): Promise<{ entries: T[]; verifiedCount: boolean } | undefined> {
  const entries = new Map<string, T>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  let totalCount: number | undefined;
  for (let count = 0; count < 50; count++) {
    let result: Page<T>;
    try {
      result = await list(cursor);
    } catch {
      warnings.push("Could not list Paseo " + kind + ".");
      return undefined;
    }
    if (result.incomplete) {
      warnings.push("Paseo SDK reported skipped or invalid entries in the " + kind + " listing.");
      return undefined;
    }
    if (count === 0) totalCount = result.totalCount;
    if (
      result.totalCount !== totalCount ||
      (totalCount !== undefined && (!Number.isSafeInteger(totalCount) || totalCount < 0))
    ) {
      warnings.push(
        "Stopped listing Paseo " + kind + " after an invalid or inconsistent total count.",
      );
      return undefined;
    }
    for (const entry of result.entries) {
      const previous = entries.get(entry.id);
      if (!previous) entries.set(entry.id, entry);
      else if (
        conflicts(previous, entry) ||
        previous.updatedAt !== entry.updatedAt ||
        previous.createdAt !== entry.createdAt
      ) {
        warnings.push(
          "Stopped listing Paseo " + kind + " after conflicting entries for the same ID.",
        );
        return undefined;
      }
    }
    if (!result.hasMore) {
      if (totalCount !== undefined && entries.size !== totalCount) {
        warnings.push("Paseo " + kind + " listing did not match its reported total count.");
        return undefined;
      }
      return { entries: [...entries.values()], verifiedCount: totalCount !== undefined };
    }
    cursor = result.nextCursor;
    if (!cursor || seen.has(cursor)) {
      warnings.push("Stopped listing Paseo " + kind + " after a missing or repeated cursor.");
      return undefined;
    }
    seen.add(cursor);
  }
  warnings.push("Stopped listing Paseo " + kind + " after 50 pages.");
  return undefined;
}

async function scanLiveEntries(client: PaseoCleanupClient, warnings: string[]) {
  const agents = await collect(
    "agents",
    (cursor) => client.listAgents(cursor),
    warnings,
    (previous, current) =>
      previous.cwd !== current.cwd ||
      previous.workspaceId !== current.workspaceId ||
      previous.archivedAt !== current.archivedAt,
  );
  const workspaces = await collect(
    "workspaces",
    (cursor) => client.listWorkspaces(cursor),
    warnings,
    (previous, current) =>
      previous.directory !== current.directory || previous.status !== current.status,
  );
  return agents && workspaces ? { agents, workspaces } : undefined;
}

async function archive(
  id: string,
  call: (id: string) => Promise<ArchiveResult>,
  kind: "archivedAgents" | "archivedWorkspaces",
  result: ReturnType<typeof report>,
): Promise<boolean> {
  try {
    const outcome = await call(id);
    if (outcome === "archived" || outcome === "gone") {
      result[outcome === "archived" ? kind : "gone"]++;
      return true;
    }
  } catch (error) {
    if (entityGone(kind === "archivedAgents" ? "agent" : "workspace", id, error)) {
      result.gone++;
      return true;
    }
  }
  // Daemon errors and identifiers may include user paths or credentials.
  result.warnings.push(
    kind === "archivedAgents"
      ? "Could not archive a Paseo agent."
      : "Could not archive a Paseo workspace.",
  );
  return false;
}

export async function cleanupLiveRun(
  client: PaseoCleanupClient,
  { dir, tmpRoot }: { dir: string; tmpRoot: string; agentIds?: readonly string[] },
) {
  const result = report();
  if (!isOwnedLivePath(dir, tmpRoot)) {
    result.warnings.push("Refused Paseo cleanup for a directory outside the live-test namespace.");
    return result;
  }

  await processLiveEntries(
    client,
    result,
    (agent) => isWithinLiveDir(agent.cwd, dir, tmpRoot),
    (ws) => ws.directory !== null && isWithinLiveDir(ws.directory, dir, tmpRoot),
    "delete",
  );
  return result;
}

function parseStrictIsoTimestamp(value: string): number | null {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u.exec(
      value,
    );
  if (!match || match[0] !== value) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (
    year === undefined ||
    month === undefined ||
    day === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined
  )
    return null;
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    Number(match[7] ?? 0) > 23 ||
    Number(match[8] ?? 0) > 59
  )
    return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function confirmedArchive(timestamp: string | null | undefined): boolean {
  return typeof timestamp === "string" && parseStrictIsoTimestamp(timestamp) !== null;
}

function canonicalDirectory(path: string): string | undefined {
  try {
    return absolute(path) ? canonicalPath(resolve(path)) : undefined;
  } catch {
    return undefined;
  }
}

async function processLiveEntries(
  client: PaseoCleanupClient,
  result: ReturnType<typeof report>,
  eligibleAgent: (agent: Agent) => boolean,
  eligibleWorkspace: (workspace: Workspace) => boolean,
  mode: "list" | "delete",
) {
  const candidates = { agents: [] as Agent[], workspaces: [] as Workspace[] };
  // A workspace archive can affect its agents. Gather all pages of both
  // directories before making any changes, and protect unconfirmed members.
  const scan = await scanLiveEntries(client, result.warnings);
  if (!scan) return candidates;

  const protectedWorkspaces = new Set<string>();
  const unassignedDirectories: string[] = [];
  for (const agent of scan.agents.entries) {
    if (confirmedArchive(agent.archivedAt)) continue;
    if (eligibleAgent(agent)) {
      candidates.agents.push(agent);
      if (
        mode !== "delete" ||
        (await archive(agent.id, (id) => client.archiveAgent(id), "archivedAgents", result))
      )
        continue;
    }
    if (agent.workspaceId) protectedWorkspaces.add(agent.workspaceId);
    else unassignedDirectories.push(agent.cwd);
  }
  const canonicalUnassigned = unassignedDirectories.map(canonicalDirectory);
  for (const ws of scan.workspaces.entries) {
    const directory = ws.directory;
    if (
      !directory ||
      ws.status === "archived" ||
      ws.status === "archiving" ||
      !eligibleWorkspace(ws)
    )
      continue;
    if (!scan.agents.verifiedCount) {
      result.warnings.push(
        "Skipped Paseo workspace archival because the agent listing had no verified total count.",
      );
      break;
    }
    const canonicalWorkspace = canonicalDirectory(directory);
    if (
      !canonicalWorkspace ||
      protectedWorkspaces.has(ws.id) ||
      canonicalUnassigned.some((cwd) => !cwd || within(cwd, canonicalWorkspace))
    ) {
      result.warnings.push(
        "Skipped a Paseo workspace because its agents could not all be safely archived.",
      );
      continue;
    }
    candidates.workspaces.push(ws);
    if (mode === "delete")
      await archive(ws.id, (id) => client.archiveWorkspace(id), "archivedWorkspaces", result);
  }
  return candidates;
}

export async function sweepLiveLeftovers(
  client: PaseoCleanupClient,
  {
    mode,
    now,
    maxAgeMs = 2 * 60 * 60 * 1000,
    tmpRoot,
  }: { mode: "list" | "delete"; now: Date; maxAgeMs?: number; tmpRoot: string },
) {
  const result = report();
  if (!Number.isFinite(now.getTime()) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new Error("Paseo sweep requires a valid clock and positive finite age.");
  }
  const cutoff = now.getTime() - maxAgeMs;
  const stale = (entry: DatedEntry) => {
    const timestamp = parseStrictIsoTimestamp(entry.updatedAt ?? entry.createdAt ?? "");
    return timestamp !== null && timestamp < cutoff;
  };
  const candidates = await processLiveEntries(
    client,
    result,
    (agent) => stale(agent) && isOwnedLivePath(agent.cwd, tmpRoot),
    (ws) => ws.directory !== null && stale(ws) && isOwnedLivePath(ws.directory, tmpRoot),
    mode,
  );
  return { mode, candidates, ...result };
}
