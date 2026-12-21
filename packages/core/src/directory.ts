import { Effect } from "effect";
import { failWith } from "./errors.ts";
import { isGroupTarget, nameProblem, type LiveSession, type Task } from "./model.ts";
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

const actionFor = (session: LiveSession, task?: Task): string | null => {
  if (session.status === "permission") return "Answer in Paseo";
  if (session.status === "unavailable") return "Check provider in Paseo";
  if (task?.status === "uncertain" || task?.status === "dispatching")
    return `Check delivery: friends resume ${task.id}`;
  if (session.status === "running") return null;
  if (session.status === "error" || task?.status === "failed")
    return task ? `Inspect: friends task ${task.id}` : "Inspect error in Paseo";
  if (task?.status === "needs-attention" || task?.status === "running")
    return `Collect reply: friends resume ${task.id}`;
  return session.attention ? "Review in Paseo" : null;
};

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
    const ledger = yield* Ledger;
    const { cwd } = yield* HostEnv;
    const links = yield* ledger.listSessions();
    const tasks = yield* ledger.listTasks();
    const host = yield* runtime.host();
    const owners = new Map(
      links.filter((link) => link.host === host).map((link) => [link.agentId, link]),
    );
    const history = new Map<string, Task[]>();
    for (const entry of tasks) {
      if (entry._tag !== "Task" || entry.task.host !== host) continue;
      const rows = history.get(entry.task.agentId) ?? [];
      rows.push(entry.task);
      history.set(entry.task.agentId, rows);
    }
    const rows: Candidate[] = [];
    for (const live of yield* runtime.discover()) {
      if (!all && live.cwd !== cwd) continue;
      const link = owners.get(live.agentId);
      const recent = (history.get(live.agentId) ?? []).toSorted((a, b) => b.id - a.id);
      // A refused send did not create a turn. Keep it visible in the inbox,
      // but do not use unsent prompts as context for a new route.
      if (routing) {
        while (recent[0]?.status === "failed" && recent[0].kind === "followup") {
          const latest = recent[0];
          const receipt = yield* ledger.receipt(latest.requestScope, latest.requestId);
          if (receipt?.status !== "failed") break;
          recent.shift();
        }
      }
      const task = recent[0];
      const prompts = recent
        .slice(0, 5)
        .map((t) => t.prompt)
        .filter(Boolean);
      const session: SessionSummary = {
        ...live,
        host,
        friend: link?.friend ?? null,
        taskId: task?.id ?? null,
        taskStatus: task?.status ?? null,
        summary: compact(prompts[0] || live.title) || "Untitled session",
        action: actionFor(live, task),
      };
      const root = recent.at(-1);
      const localAsk =
        !!root &&
        (root.kind === "direct" || root.kind === "group") &&
        root.requestScope === "ask:" + root.target &&
        !recent.some(
          (t) =>
            t.requestId.startsWith("slack:") ||
            t.requestId.startsWith("daemon:") ||
            t.kind === "attached",
        );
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
    "can you should help how what about new existing first second one suggest give follow run agent session sessions paseo file files only changes current project using task read report please now fix check friends issue continue investigate debug debugging work again review update implement test tests"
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
    const registry = yield* FriendRegistry;
    const group = isGroupTarget(target);
    const name = group ? target.slice(1) : target;
    const problem = nameProblem(group ? "group" : "friend", name);
    if (problem) return yield* failWith("invalid", problem);
    if (group) {
      const roster = yield* registry.readGroup(name);
      return roster.members.filter((member) => member !== roster.lead);
    }
    yield* registry.readFriend(name);
    return [name];
  });

export const planRoute = (target: string, prompt: string, ask?: { name: string; model: string }) =>
  Effect.gen(function* () {
    const members = ask ? [ask.name] : yield* routingMembers(target);
    const ledger = yield* Ledger;
    const terms = tokens(prompt);
    const rows = yield* directory(false, true);
    const registry = yield* FriendRegistry;
    const profiles = yield* registry.listFriends();
    const skills = new Map<string, Set<string>>();
    for (const entry of profiles) {
      if (entry._tag === "Readable" && members.includes(entry.friend.name)) {
        skills.set(entry.friend.name, tokens(entry.friend.description));
      }
    }
    const candidates = rows
      .flatMap(({ session, topics, task, localAsk }) => {
        if (
          !task ||
          !session.friend ||
          !members.includes(session.friend) ||
          session.friend !== task.friend
        )
          return [];
        // A route selects a worker. An ask may only return to its own Friend
        // or the same group's lead, never a Slack thread or a delegated session.
        if (ask) {
          if (!localAsk || task.target !== target || session.model !== ask.model) return [];
        } else if (isGroupTarget(task.target)) return [];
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
    const best = candidates[0];
    const result = (
      decision: RoutePlan["decision"],
      reason: string,
      match: SessionSummary | null = null,
    ): RoutePlan => ({ decision, reason, match, candidates: candidates.slice(0, 5) });
    if (!best)
      return result(
        "none",
        "No matching linked session here. Use friends sessions --live, link a session, or start work with friends ask.",
      );
    if (
      best.matched.length === candidates[1]?.matched.length &&
      best.skills.length === candidates[1]?.skills.length
    )
      return result(
        "ambiguous",
        "Several sessions match equally. Choose one with friends resume <task>.",
      );
    if (best.matched.length < (ask ? 2 : Math.min(2, terms.size)))
      return result("ambiguous", "The match is weak. Choose a task with friends resume <task>.");
    const s = best.session;
    if (s.taskId === null) return result("blocked", "No task belongs to this session.", s);
    yield* ledger.conversation(s.taskId);
    const pending = yield* ledger.unsettledOn(s.agentId, null);
    if (pending)
      return result(
        "blocked",
        `Task #${pending.id} has unsettled work. Run friends resume ${pending.id} first.`,
        s,
      );
    if (s.status !== "idle" && (ask || s.status !== "closed"))
      return result("blocked", `Session is ${s.status}. Check it in Paseo.`, s);
    if (s.taskStatus !== "completed")
      return result("blocked", `Inspect task #${s.taskId} before continuing.`, s);
    return result(
      "reuse",
      `Matched ${best.matched.join(", ")}.${best.skills.length ? ` Friend expertise: ${best.skills.join(", ")}.` : ""}`,
      s,
    );
  });
