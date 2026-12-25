import { readTarget } from "./target.ts";
import { Effect } from "effect";
import { failWith } from "./errors.ts";
import {
  isGroupTarget,
  runtimeLabel,
  type DeliveryReceipt,
  type LiveSession,
  type SessionLink,
  type Task,
} from "./model.ts";
import { AgentRuntime, FriendRegistry, HostEnv, Ledger } from "./ports.ts";

export interface SessionSummary extends LiveSession {
  readonly host: string;
  readonly friend: string | null;
  readonly taskId: number | null;
  readonly taskStatus: Task["status"] | null;
  readonly summary: string;
  readonly action: string | null;
}

const compact = (text: string) => text.replace(/\s+/gu, " ").trim().slice(0, 160);
const inspectTaskAction = (taskId: number) => `Inspect: gettomo task ${taskId}`;

const actionFor = (session: LiveSession, label: string, task?: Task): string | null => {
  if (session.status === "permission") return `Answer in ${label}`;
  if (session.status === "unavailable") return `Check provider in ${label}`;
  if (task?.status === "uncertain" || task?.status === "dispatching")
    return `Check delivery: gettomo resume ${task.id}`;
  if (session.status === "running") return null;
  if (session.status === "error" || task?.status === "failed")
    return task ? inspectTaskAction(task.id) : `Inspect error in ${label}`;
  if (task?.status === "needs-attention" || task?.status === "running")
    return `Collect reply: gettomo resume ${task.id}`;
  return session.attention ? `Review in ${label}` : null;
};

export interface DispatchFailure {
  readonly taskId: number;
  readonly status: "failed";
  readonly action: string;
}

export const discoverDispatchFailures = (
  host: string,
  visibleTaskIds: ReadonlySet<number> = new Set(),
) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    if (!runtime.unclaimedStarts) return [];
    const { cwd } = yield* HostEnv;
    const starts = yield* runtime.unclaimedStarts(cwd);
    if (!starts.length) return [];
    const ledger = yield* Ledger;
    const seen = new Set<number>();
    const failures: DispatchFailure[] = [];
    for (const start of starts) {
      if (start.host !== host) continue;
      const entries = yield* ledger.tasksForSession(start.agentId);
      for (const entry of entries) {
        if (entry._tag !== "Task") continue;
        const task = entry.task;
        if (
          task.host !== host ||
          task.status !== "failed" ||
          visibleTaskIds.has(task.id) ||
          seen.has(task.id)
        )
          continue;
        const receipt = yield* ledger.receipt(task.requestScope, task.requestId);
        if (
          receipt?.status === "failed" &&
          receipt.taskId === task.id &&
          receipt.agentId === task.agentId &&
          receipt.messageId === start.messageId
        ) {
          seen.add(task.id);
          failures.push({
            taskId: task.id,
            status: "failed",
            action: inspectTaskAction(task.id),
          });
        }
      }
    }
    return failures.toSorted((a, b) => a.taskId - b.taskId);
  });

export interface DirectoryOptions {
  readonly all: boolean;
  readonly inbox: boolean;
  readonly search?: string | undefined;
}

interface Candidate {
  readonly session: SessionSummary;
  readonly topics: string;
  readonly localAsk: boolean;
  readonly task: Task | undefined;
}

// Keep the directory read-only. The runtime supplies metadata; only local prompts
// are used for matching. No timeline fetches or memory reads are needed.
const directory = (all: boolean, routing = false) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const label = runtimeLabel(runtime.name);
    const ledger = yield* Ledger;
    const { cwd } = yield* HostEnv;
    const links = yield* ledger.listSessions();
    const host = yield* runtime.host();
    const owners = new Map(
      links.filter((link) => link.host === host).map((link) => [link.agentId, link]),
    );
    const rows: Candidate[] = [];
    for (const live of yield* runtime.discover()) {
      if (!all && live.cwd !== cwd) continue;
      const link = owners.get(live.agentId);
      const entries = yield* ledger.tasksForSession(live.agentId);
      const recent = entries.flatMap((entry) =>
        entry._tag === "Task" && entry.task.host === host
          ? [{ task: entry.task, local: entry.local }]
          : [],
      );
      // A refused send did not create a turn. Keep it visible in the inbox,
      // but do not use unsent prompts as context for a new route.
      if (routing) {
        while (recent[0]?.task.status === "failed" && recent[0].task.kind === "followup") {
          const latest = recent[0].task;
          const receipt = yield* ledger.receipt(latest.requestScope, latest.requestId);
          if (receipt?.status !== "failed") break;
          recent.shift();
        }
      }
      const task = recent[0]?.task;
      const prompts = recent
        .slice(0, 5)
        .map((entry) => entry.task.prompt)
        .filter(Boolean);
      const session: SessionSummary = {
        ...live,
        host,
        friend: link?.friend ?? null,
        taskId: task?.id ?? null,
        taskStatus: task?.status ?? null,
        summary: compact(prompts[0] || live.title) || "Untitled session",
        action: actionFor(live, label, task),
      };
      const root = recent.at(-1)?.task;
      const localAsk =
        !!root &&
        (root.kind === "direct" || root.kind === "group") &&
        root.requestScope === "ask:" + root.target &&
        recent.every((entry) => entry.local && entry.task.kind !== "attached");
      rows.push({ session, task, localAsk, topics: [live.title, ...prompts].join(" ") });
    }
    return rows;
  });

export const discoverSessions = (options: DirectoryOptions) =>
  Effect.gen(function* () {
    const query = options.search?.toLowerCase().trim();
    const entries = yield* directory(options.all);
    return entries
      .filter(
        ({ session: s, topics }) =>
          (!options.inbox || s.action !== null) &&
          (!query ||
            [topics, s.agentId, s.model, s.cwd, s.friend, s.status].some((v) =>
              v?.toLowerCase().includes(query),
            )),
      )
      .map((e) => e.session)
      .toSorted(
        (a, b) =>
          Number(Boolean(b.action)) - Number(Boolean(a.action)) ||
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.agentId.localeCompare(b.agentId),
      );
  });

// Exclude the CLI's boilerplate and conversational filler from topic evidence.
const ignored = new Set(
  (
    "a an and are as at be by do did for from had has if in is it me my no of on or our that the this to up we was will with would your " +
    "can you should help how what about new existing first second one suggest give follow run agent session sessions paseo file files only changes current project using task read report please now fix check friends gettomo issue continue investigate debug debugging work again review update implement test tests"
  ).split(" "),
);
const tokens = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (t) => t.length >= 2 && !ignored.has(t),
    ),
  );

export interface RoutePlan {
  readonly decision: "reuse" | "none" | "ambiguous" | "blocked";
  readonly match: SessionSummary | null;
  readonly reason: string;
  readonly candidates: ReadonlyArray<{
    session: SessionSummary;
    matched: ReadonlyArray<string>;
    skills: ReadonlyArray<string>;
  }>;
}

export const routingMembers = (target: string) =>
  Effect.gen(function* () {
    const resolved = yield* readTarget(target);
    if (resolved.kind === "friend") return [resolved.friend.name];
    return resolved.group.members.filter((member) => member !== resolved.group.lead);
  });

const rank = (
  target: string | null,
  prompt: string,
  ask?: { name: string; model: string },
  advice = false,
) =>
  Effect.gen(function* () {
    const members = ask ? [ask.name] : target === null ? null : yield* routingMembers(target);
    const terms = tokens(prompt);
    const rows = yield* directory(false, true);
    const registry = yield* FriendRegistry;
    const profiles = yield* registry.listFriends();
    const skills = new Map<string, Set<string>>();
    const roles = new Map<string, string>();
    for (const entry of profiles) {
      if (entry._tag === "Readable" && (!members || members.includes(entry.friend.name))) {
        skills.set(entry.friend.name, tokens(entry.friend.description));
        roles.set(entry.friend.name, entry.friend.preset);
      }
    }
    const candidates = rows
      .flatMap(({ session, topics, task, localAsk }) => {
        if (
          !task ||
          !session.friend ||
          (members && !members.includes(session.friend)) ||
          (advice && !skills.has(session.friend)) ||
          session.friend !== task.friend
        )
          return [];
        // A route selects a worker. An ask may only return to its own Friend
        // or the same group's lead, never a Slack thread or a delegated session.
        if (ask) {
          if (!localAsk || task.target !== target || session.model !== ask.model) return [];
        } else if (isGroupTarget(task.target) && !(advice && !target)) return [];
        const vocabulary = tokens(topics);
        const matched = [...terms].filter((term) => vocabulary.has(term));
        const expertise = [...terms].filter((term) => skills.get(session.friend ?? "")?.has(term));
        return matched.length ? [{ session, matched, skills: expertise }] : [];
      })
      .toSorted(
        (a, b) =>
          b.matched.length - a.matched.length ||
          b.skills.length - a.skills.length ||
          b.session.updatedAt.localeCompare(a.session.updatedAt),
      );
    return { terms, skills, candidates, roles };
  });

export const planRoute = (target: string, prompt: string, ask?: { name: string; model: string }) =>
  Effect.gen(function* () {
    const { terms, candidates } = yield* rank(target, prompt, ask);
    return yield* select(candidates, ask ? 2 : Math.min(2, terms.size), !ask);
  });

const select = (candidates: RoutePlan["candidates"], minimum: number, allowClosed: boolean) =>
  Effect.gen(function* () {
    const runtime = yield* AgentRuntime;
    const label = runtimeLabel(runtime.name);
    const ledger = yield* Ledger;
    const best = candidates[0];
    const result = (
      decision: RoutePlan["decision"],
      reason: string,
      match: SessionSummary | null = null,
    ): RoutePlan => ({ decision, reason, match, candidates: candidates.slice(0, 5) });
    if (!best)
      return result(
        "none",
        "No matching linked session here. Use gettomo sessions --live, link a session, or start work with gettomo ask.",
      );
    if (
      best.matched.length === candidates[1]?.matched.length &&
      best.skills.length === candidates[1]?.skills.length
    )
      return result(
        "ambiguous",
        "Several sessions match equally. Choose one with gettomo resume <task>.",
      );
    if (best.matched.length < minimum)
      return result("ambiguous", "The match is weak. Choose a task with gettomo resume <task>.");
    const s = best.session;
    if (s.taskId === null) return result("blocked", "No task belongs to this session.", s);
    yield* ledger.conversation(s.taskId);
    const pending = yield* ledger.unsettledOn(s.agentId, null);
    if (pending)
      return result(
        "blocked",
        `Task #${pending.id} has unsettled work. Run gettomo resume ${pending.id} first.`,
        s,
      );
    if (s.status !== "idle" && (!allowClosed || s.status !== "closed"))
      return result("blocked", `Session is ${s.status}. Check it in ${label}.`, s);
    if (s.taskStatus !== "completed")
      return result("blocked", `Inspect task #${s.taskId} before continuing.`, s);
    return result(
      "reuse",
      `Matched ${best.matched.join(", ")}.${best.skills.length ? ` Friend expertise: ${best.skills.join(", ")}.` : ""}`,
      s,
    );
  });

export const delivered = (task: Task, receipt: DeliveryReceipt | null) =>
  receipt?.status === "delivered" &&
  receipt.taskId === task.id &&
  receipt.agentId === task.agentId &&
  !!receipt.messageId;

export const sessionOrigin = (source: Task, session: SessionLink | null) =>
  Ledger.use((ledger) =>
    Effect.gen(function* () {
      if (
        !session ||
        session.agentId !== source.agentId ||
        session.friend !== source.friend ||
        session.host !== source.host ||
        session.taskId === null ||
        !Number.isSafeInteger(session.taskId) ||
        session.taskId < 1
      )
        return null;
      const origin = yield* ledger.getTask(session.taskId);
      return origin.id === session.taskId &&
        origin.agentId === source.agentId &&
        origin.host === source.host &&
        origin.friend === source.friend
        ? origin
        : null;
    }),
  );

export const linkedSessionReplacement = (source: Task, session: SessionLink | null, origin: Task) =>
  session?.origin === "linked" && origin.id === source.id && !isGroupTarget(source.target);

// Suggestions and explicit thread links must agree on the origin and current membership.
export const canContinue = (source: Task, allowLinkedReplacement = false) =>
  Effect.gen(function* () {
    const ledger = yield* Ledger;
    if (
      source.status !== "completed" ||
      (source.target !== source.friend && !isGroupTarget(source.target))
    )
      return false;
    const session = yield* ledger.session(source.agentId);
    const receipt = yield* ledger.receipt(source.requestScope, source.requestId);
    if (!allowLinkedReplacement && !delivered(source, receipt)) return false;
    const origin = yield* sessionOrigin(source, session);
    if (
      !origin ||
      (!delivered(source, receipt) &&
        !(
          receipt?.status === "delivered" &&
          receipt.taskId === source.id &&
          !!receipt.messageId &&
          linkedSessionReplacement(source, session, origin)
        ))
    )
      return false;
    const profiles = yield* FriendRegistry;
    yield* profiles.readFriend(source.friend);
    const owner =
      origin.kind === "delegated" && origin.parentId !== null
        ? yield* ledger.getTask(origin.parentId)
        : source;
    if (isGroupTarget(owner.target)) {
      const group = yield* profiles.readGroup(owner.target.slice(1));
      if (group.lead !== owner.friend || !group.members.includes(source.friend)) return false;
    }
    return true;
  });

export interface Suggestion {
  decision: "session" | "friend" | "ambiguous" | "blocked" | "none";
  friend: string | null;
  taskId: number | null;
  reason: string;
}

const result = (
  decision: Suggestion["decision"],
  reason: string,
  friend: string | null = null,
  taskId: number | null = null,
): Suggestion => ({ decision, reason, friend, taskId });

// A shareable projection: never include the prompt, title, directory or matched terms.
export const suggestWork = (input: string) =>
  Effect.gen(function* () {
    const [first, ...rest] = input.trim().split(/\s+/u);
    const group = first?.startsWith("@") ? first : null;
    const prompt = group ? rest.join(" ") : input.trim();
    if (!prompt) return yield* failWith("usage", "Use suggest [@group] <prompt>.");
    const { terms, skills, candidates, roles } = yield* rank(group, prompt, undefined, true);
    const plan = yield* select(candidates, 2, true);
    if (plan.decision === "ambiguous") {
      const weak = (candidates[0]?.matched.length ?? 0) < 2;
      return result(
        "ambiguous",
        weak
          ? "Only one topic matched. Add more detail."
          : "Several sessions match equally. Choose a task from sessions.",
      );
    }
    if (plan.match) {
      const { taskId, friend, agentId, host } = plan.match;
      const ledger = yield* Ledger;
      if (plan.decision === "reuse" && taskId && friend) {
        const task = yield* ledger.getTask(taskId);
        if (
          task.agentId === agentId &&
          task.host === host &&
          task.friend === friend &&
          (yield* canContinue(task))
        )
          return result(
            "session",
            "Unique session matching " + candidates[0]!.matched.length + " topics.",
            friend,
            taskId,
          );
      }
      return result(
        "blocked",
        plan.decision === "blocked"
          ? plan.reason
          : "The session link, delivery receipt or current membership could not be verified.",
        friend,
        taskId,
      );
    }
    // Only use role verbs if descriptions give no signal. A role never
    // overrides evidence from the current session or an explicit description.
    const hints = new Set(prompt.toLowerCase().match(/[a-z]+/g) ?? []);
    const roleScore = (name: string) => {
      const role = roles.get(name);
      const words =
        role === "engineer"
          ? ["debug", "fix", "refactor", "implement", "bug", "code", "tests"]
          : role === "manager"
            ? ["plan", "assign", "coordinate", "delegate", "prioritize"]
            : [];
      return words.filter((w) => hints.has(w)).length;
    };
    const described = [...skills].map(([friend, words]) => ({
      friend,
      score: [...terms].filter((term) => words.has(term)).length,
    }));
    const byDescription = described.some((item) => item.score > 0);
    const experts = (
      byDescription
        ? described
        : described.map(({ friend }) => ({ friend, score: roleScore(friend) }))
    ).toSorted((a, b) => b.score - a.score);
    const best = experts[0];
    if (!best?.score)
      return result(
        "none",
        "No matching session or Friend description. Choose a Friend explicitly.",
      );
    if (best.score === experts[1]?.score)
      return result("ambiguous", "Several Friends match equally. Choose a Friend explicitly.");
    return result(
      "friend",
      byDescription ? "Best match by Friend description." : "Best match by preset role.",
      best.friend,
    );
  });
