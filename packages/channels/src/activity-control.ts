import { randomBytes } from "node:crypto";
import {
  ACTIVITY_GROUPS,
  FriendsError,
  readActivityCard,
  readActivityInbox,
  setActivityWatch,
  type ActivityItem,
  type ActivityWatchHandle,
} from "@gettomo/core";
import type { Execute } from "./config.ts";
import type { ChatControl } from "./control.ts";

export const ACTIVITY_PAGE_SIZE = 4;
export const MAX_ACTIVITY_TOKENS = 256;
export const ACTIVITY_TOKEN_TTL = 30 * 60 * 1000;
const inboxPrefix = "fi:";
export const activityToken = /^f[ai]:[a-f0-9]{24}$/u;
export const activityDmOnly =
  "Use /tomo inbox or /tomo activity in your direct message with GetTomo.";
export const activityThread =
  "Open a new message in your direct message with GetTomo to use Activity Center.";
export const activityPrimary = "Use this command with your primary GetTomo bot.";
export const activityUnavailable =
  "Could not open Activity Center. Check the bot's connection and retry.";
export const activityExpired = "This card has expired. Run the command again.";
const inboxExpired = "This inbox card has expired. Open /tomo inbox again.";
export const activityOwnerOnly = "Only the paired owner can use Activity Center.";
export type DmState = "match" | "non-match" | "error";

export interface RenderedActivityCard {
  readonly text: string;
  readonly rows: readonly (readonly { readonly label: string; readonly token: string }[])[];
}

type ActivityPage = { view: "activity" | "find"; page: number };
type InboxPage = { view: "inbox"; page: number };
type Page = ActivityPage | InboxPage;
type Action =
  | InboxPage
  | (ActivityPage & {
      watch?: ActivityWatchHandle & { followed: boolean };
    });
type Entry = { channel: string; stamp: string; expires: number; action: Action };
type Render = {
  card: RenderedActivityCard;
  commit: (stamp: string, previousStamp?: string) => void;
};
type CardResult = Render | string | null;

export const activityRefusal = (primary: boolean, thread: boolean, dm: DmState) =>
  !primary
    ? activityPrimary
    : thread
      ? activityThread
      : dm === "error"
        ? activityUnavailable
        : dm === "non-match"
          ? activityDmOnly
          : null;

const line = ({ taskId, friend, target, group, reason }: ActivityItem) => {
  const heading = ACTIVITY_GROUPS.find(([, , status]) => status === group)?.[1] ?? "Quiet";
  return `${taskId ? "#" + taskId : "Unknown task"} [${friend}]${target.startsWith("@") ? " " + target : ""} · ${heading} / ${reason}`;
};

const paginate = <T>(items: readonly T[], requested: number) => {
  const last = Math.max(0, Math.ceil(items.length / ACTIVITY_PAGE_SIZE) - 1);
  const page = Math.min(last, Math.max(0, requested));
  return {
    page,
    last,
    selected: items.slice(page * ACTIVITY_PAGE_SIZE, (page + 1) * ACTIVITY_PAGE_SIZE),
  };
};

const safe = async (operation: () => Promise<CardResult>): Promise<CardResult> => {
  try {
    return await operation();
  } catch {
    return activityUnavailable;
  }
};

export function makeActivityControl(execute: Execute, now = Date.now) {
  const tokens = new Map<string, Entry>();
  let generation = 0;
  const render = async (
    channel: string,
    state: Page,
    authorized: () => boolean,
    notice = "",
  ): Promise<Render | null> => {
    if (!authorized()) return null;
    const currentGeneration = generation;
    const actions = new Map<string, Action>();
    const button = (label: string, action: Action) => {
      const token =
        (action.view === "inbox" ? inboxPrefix : "fa:") + randomBytes(12).toString("hex");
      actions.set(token, action);
      return { label, token };
    };
    const navigation = (page: number, last: number, extra: ReturnType<typeof button>[] = []) => [
      button("Refresh", { ...state, page }),
      ...extra,
      ...(page > 0 ? [button("< Prev", { ...state, page: page - 1 })] : []),
      ...(page < last ? [button("Next >", { ...state, page: page + 1 })] : []),
    ];
    let card: RenderedActivityCard;
    if (state.view === "inbox") {
      const projects = await execute(readActivityInbox);
      const items = projects.flatMap(({ project, tasks }) =>
        tasks.map((task) => ({ project, ...task })),
      );
      const { page, last, selected } = paginate(items, state.page);
      const lines = selected.flatMap(({ project, taskId, friend, nextStep }, index) => [
        ...(project !== selected[index - 1]?.project ? [`Project · ${project}`] : []),
        `#${taskId} [${friend}] · ${nextStep}`,
      ]);
      card = {
        text: [
          `Needs you (${items.length})`,
          ...(notice ? [notice] : []),
          ...(lines.length ? lines : ["Nothing needs your attention."]),
        ].join("\n"),
        rows: [navigation(page, last)],
      };
    } else {
      const find = state.view === "find";
      const {
        rows: items,
        runtimeLabel,
        followedCount,
        counts,
      } = await execute(readActivityCard(find));
      const { page, last, selected } = paginate(items, state.page);
      const rows = selected.map(({ item, followed, handle }) => [
        button(
          (followed ? "Unfollow" : "Follow") + (item.taskId ? " #" + item.taskId : " session"),
          {
            view: find ? "find" : "activity",
            page,
            watch: { ...handle, followed: !followed },
          },
        ),
      ]);
      rows.push(
        navigation(page, last, [
          button(find ? "Back to Activity" : "Find sessions", {
            view: find ? "activity" : "find",
            page: 0,
          }),
        ]),
      );
      const empty = find
        ? "No managed sessions to show."
        : followedCount
          ? "No active sessions on your watchlist."
          : "Your watchlist is empty. Choose Find sessions to follow one.";
      const heading = find
        ? "Find sessions · " + runtimeLabel
        : `Activity Center · ${runtimeLabel} · Watchlist (${followedCount})`;
      const summary = ACTIVITY_GROUPS.map(([key, label]) => `${label} (${counts[key] ?? 0})`).join(
        " · ",
      );
      card = {
        text: [
          heading,
          ...(!find ? [summary] : []),
          ...(notice ? [notice] : []),
          ...(selected.length ? selected.map(({ item }) => line(item)) : [empty]),
        ].join("\n"),
        rows,
      };
    }
    return {
      card,
      commit(stamp, previousStamp = stamp) {
        if (!authorized() || generation !== currentGeneration) return;
        const time = now();
        for (const [token, entry] of tokens)
          if (
            entry.expires <= time ||
            (entry.channel === channel && (entry.stamp === stamp || entry.stamp === previousStamp))
          )
            tokens.delete(token);
        for (const [token, action] of actions)
          tokens.set(token, { channel, stamp, expires: time + ACTIVITY_TOKEN_TTL, action });
        while (tokens.size > MAX_ACTIVITY_TOKENS) tokens.delete(tokens.keys().next().value!);
      },
    };
  };
  return {
    clear() {
      generation++;
      tokens.clear();
    },
    open(channel: string, command: ChatControl, authorized: () => boolean) {
      return safe(() =>
        command.action === "usage"
          ? Promise.resolve(command.text)
          : render(
              channel,
              { view: command.action === "inbox" ? "inbox" : "activity", page: 0 },
              authorized,
            ),
      );
    },
    click(
      channel: string,
      stamp: string,
      token: string,
      authorized: () => boolean,
      inaccessible = false,
    ) {
      return safe(async () => {
        if (!authorized()) return null;
        const entry = tokens.get(token);
        const inbox = token.startsWith(inboxPrefix);
        const expired = inbox ? inboxExpired : activityExpired;
        if (inbox && entry && (entry.channel !== channel || entry.stamp !== stamp)) return expired;
        // A queued double-click must not replace a newer page with page one.
        if (inbox && !entry) {
          const time = now();
          for (const current of tokens.values()) {
            if (current.channel === channel && current.stamp === stamp && current.expires > time)
              return null;
          }
        }
        if (!entry || entry.channel !== channel || entry.stamp !== stamp || entry.expires <= now())
          return inaccessible
            ? expired
            : render(
                channel,
                { view: inbox ? "inbox" : "activity", page: 0 },
                authorized,
                "Card refreshed. Choose an action again.",
              );
        let notice = "";
        if ("watch" in entry.action && entry.action.watch) {
          try {
            await execute(setActivityWatch({ ...entry.action.watch, authorized }));
          } catch (error) {
            if (error instanceof FriendsError && error.code === "conflict")
              notice = "The watchlist changed. Review the refreshed card.";
            else throw error;
          }
        }
        const { view, page } = entry.action;
        return render(channel, { view, page }, authorized, notice);
      });
    },
  };
}
export type ActivityControl = ReturnType<typeof makeActivityControl>;
