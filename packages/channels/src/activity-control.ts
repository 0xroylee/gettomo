import { randomBytes } from "node:crypto";
import {
  ACTIVITY_GROUPS,
  FriendsError,
  readActivityCard,
  setActivityWatch,
  type ActivityItem,
  type ActivityWatchHandle,
} from "@gettomo/core";
import type { Execute } from "./config.ts";
import type { ChatControl } from "./control.ts";

export const ACTIVITY_PAGE_SIZE = 4;
export const MAX_ACTIVITY_TOKENS = 256;
export const ACTIVITY_TOKEN_TTL = 30 * 60 * 1000;
export const activityToken = /^fa:[a-f0-9]{24}$/u;
export const activityDmOnly = "Use /tomo activity in your direct message with GetTomo.";
export const activityThread =
  "Open a new message in your direct message with GetTomo to use Activity Center.";
export const activityPrimary = "Use /tomo activity with your primary GetTomo bot.";
export const activityUnavailable =
  "Could not open Activity Center. Check the bot's connection and retry.";
export const activityExpired = "This Activity Center card has expired. Open /tomo activity again.";
export const activityOwnerOnly = "Only the paired owner can use Activity Center.";
export type DmState = "match" | "non-match" | "error";

export interface RenderedActivityCard {
  readonly text: string;
  readonly rows: readonly (readonly { readonly label: string; readonly token: string }[])[];
}

type Page = { find: boolean; page: number };
type Action = Page & {
  watch?: ActivityWatchHandle & { followed: boolean };
};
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
    const {
      rows: items,
      runtimeLabel,
      followedCount,
      counts,
    } = await execute(readActivityCard(state.find));
    const last = Math.max(0, Math.ceil(items.length / ACTIVITY_PAGE_SIZE) - 1);
    const page = Math.min(last, Math.max(0, state.page));
    const selected = items.slice(page * ACTIVITY_PAGE_SIZE, (page + 1) * ACTIVITY_PAGE_SIZE);
    const actions = new Map<string, Action>();
    const button = (label: string, action: Action) => {
      const token = "fa:" + randomBytes(12).toString("hex");
      actions.set(token, action);
      return { label, token };
    };
    const rows = selected.map(({ item, followed, handle }) => [
      button((followed ? "Unfollow" : "Follow") + (item.taskId ? " #" + item.taskId : " session"), {
        find: state.find,
        page,
        watch: { ...handle, followed: !followed },
      }),
    ]);
    rows.push([
      button("Refresh", { find: state.find, page }),
      button(state.find ? "Back to Activity" : "Find sessions", { find: !state.find, page: 0 }),
      ...(page > 0 ? [button("< Prev", { find: state.find, page: page - 1 })] : []),
      ...(page < last ? [button("Next >", { find: state.find, page: page + 1 })] : []),
    ]);
    const empty = state.find
      ? "No managed sessions to show."
      : followedCount
        ? "No active sessions on your watchlist."
        : "Your watchlist is empty. Choose Find sessions to follow one.";
    const heading = state.find
      ? "Find sessions · " + runtimeLabel
      : `Activity Center · ${runtimeLabel} · Watchlist (${followedCount})`;
    const summary = ACTIVITY_GROUPS.map(([key, label]) => `${label} (${counts[key] ?? 0})`).join(
      " · ",
    );
    return {
      card: {
        text: [
          heading,
          ...(!state.find ? [summary] : []),
          ...(notice ? [notice] : []),
          ...(selected.length ? selected.map(({ item }) => line(item)) : [empty]),
        ].join("\n"),
        rows,
      },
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
          : render(channel, { find: false, page: 0 }, authorized),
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
        if (!entry || entry.channel !== channel || entry.stamp !== stamp || entry.expires <= now())
          return inaccessible
            ? activityExpired
            : render(
                channel,
                { find: false, page: 0 },
                authorized,
                "Card refreshed. Choose an action again.",
              );
        let notice = "";
        if (entry.action.watch) {
          try {
            await execute(setActivityWatch({ ...entry.action.watch, authorized }));
          } catch (error) {
            if (error instanceof FriendsError && error.code === "conflict")
              notice = "The watchlist changed. Review the refreshed card.";
            else throw error;
          }
        }
        return render(channel, entry.action, authorized, notice);
      });
    },
  };
}
export type ActivityControl = ReturnType<typeof makeActivityControl>;
