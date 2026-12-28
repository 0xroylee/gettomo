import { roster } from "./target.ts";
import { Effect, Option } from "effect";
import { discoverSessions, sessionBlockerKind } from "./directory.ts";
import { FriendsError } from "./errors.ts";
import {
  STARTER_COMMANDS,
  type Blocker,
  type GroupConfig,
  type InstantView,
  nameProblem,
} from "./model.ts";
import { FriendRegistry, HostEnv, Ledger } from "./ports.ts";

export const chatCommands = Effect.gen(function* () {
  const registry = yield* FriendRegistry;
  if (!registry.listCommands) return STARTER_COMMANDS;
  const entries = yield* registry.listCommands();
  return yield* Effect.forEach(entries, (entry) =>
    entry._tag === "Command"
      ? Effect.succeed(entry.command)
      : Effect.fail(
          new FriendsError({
            code: "blocked",
            message: "Unreadable commands.yaml. " + entry.problem,
          }),
        ),
  );
});

export const chatName = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

function badge(name: string, groups: readonly GroupConfig[], preset?: string) {
  const roles = groups
    .filter((g) => g.members.includes(name))
    .map((g) => "@" + g.name + (g.lead === name ? " lead" : ""));
  return roles.length
    ? roles.join(", ")
    : preset === "custom"
      ? "teammate"
      : (preset ?? "teammate");
}

export const chatRole = (name: string, target: string) =>
  Effect.map(roster, ({ friends, groups }) =>
    badge(
      name,
      target.startsWith("@") ? groups.filter((g) => "@" + g.name === target) : [],
      friends.find((f) => f.name === name)?.preset,
    ),
  );

function projectName(cwd: string | undefined): string | null {
  const path = cwd?.replace(/[/\\]+$/u, "");
  if (!path || /^[A-Za-z]:$/u.test(path)) return null;
  return (
    path
      .split(/[/\\]/u)
      .at(-1)
      ?.replace(/\p{Cc}/gu, "") || null
  );
}

export const renderInstantView = ({
  view,
  includeDetails,
  blockers = [],
  network,
}: {
  view: InstantView;
  includeDetails: boolean;
  blockers?: readonly Blocker[];
  network?: "slack" | "discord" | "telegram";
}) =>
  Effect.gen(function* () {
    if (view === "help") {
      const commands = yield* chatCommands;
      return [
        "GetTomo commands",
        ...commands
          .filter((c) => c.enabled)
          .map(
            (c) =>
              "/" +
              (network === "telegram" ? c.name.replaceAll("-", "_") : c.name) +
              (includeDetails ? " · " + c.description : ""),
          ),
      ].join("\n");
    }
    const { friends, groups } = yield* roster;
    const teammate = (name: string) =>
      chatName(name) +
      " (" +
      badge(name, groups, friends.find((f) => f.name === name)?.preset) +
      ")";
    if (view === "team") return ["Team", ...friends.map((f) => teammate(f.name))].join("\n");
    const ledger = yield* Ledger;
    const entries =
      view === "tasks" ? yield* ledger.recentTasks(15) : (yield* ledger.listTasks()).toReversed();
    const env = yield* HostEnv;
    const now = Date.parse(env.now());
    const project = view === "whats-going-on" && includeDetails ? projectName(env.cwd) : null;
    const discovered =
      view === "whats-going-on"
        ? yield* discoverSessions({ all: true, inbox: false }).pipe(
            Effect.timeoutOption("60 millis"),
            Effect.catch(() => Effect.succeed(Option.none())),
          )
        : Option.none();
    const urgent: string[] = [];
    const ordinary: string[] = [];
    for (const entry of entries) {
      if (entry._tag === "UnreadableTask" || nameProblem("friend", entry.task.friend)) {
        const id = entry._tag === "UnreadableTask" ? entry.id : entry.task.id;
        (view === "whats-going-on" ? urgent : ordinary).push("#" + id + " unreadable");
        continue;
      }
      const task = entry.task;
      const settled = task.status === "completed" || task.status === "failed";
      if (view === "whats-going-on" && task.status === "completed") continue;
      if (
        view === "daily-review" &&
        settled &&
        now - Date.parse(task.updatedAt) >= RECENTLY_FINISHED_WINDOW_MS
      )
        continue;
      const live = Option.isSome(discovered)
        ? discovered.value.find(
            (s) =>
              s.host === task.host &&
              (s.taskId === task.id || (s.taskId === null && s.agentId === task.agentId)),
          )
        : undefined;
      const blocker = Option.isSome(discovered)
        ? live && sessionBlockerKind(live.status, task.status)
        : blockers.find((b) => b.task === task.id)?.kind;
      if (view === "whats-going-on" && task.status === "failed" && !blocker) continue;
      const status = blocker ?? live?.status ?? task.status;
      const snippet =
        includeDetails && view !== "tasks"
          ? (task.result ?? task.prompt)
              .trim()
              .split(/\r\n|[\r\n\u0085\u2028\u2029]/, 1)[0]
              ?.replace(/\p{Cc}/gu, "")
              .slice(0, 120)
          : "";
      const priority =
        view === "whats-going-on" &&
        (blocker || status === "needs-attention" || status === "uncertain");
      (priority ? urgent : ordinary).push(
        "#" +
          task.id +
          " " +
          teammate(task.friend) +
          " · " +
          status +
          (snippet ? " · " + snippet : ""),
      );
    }
    const lines = [...urgent, ...ordinary];
    return [
      view === "tasks" ? "Tasks" : view === "daily-review" ? "Daily review" : "What's going on",
      ...(project ? ["Project: " + project] : []),
      ...lines.slice(0, 15),
      ...(lines.length ? [] : ["No matching tasks."]),
    ].join("\n");
  });

export const RECENTLY_FINISHED_WINDOW_MS = 86_400_000;
