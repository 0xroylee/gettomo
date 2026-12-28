import { modelNote } from "./analysis.ts";
import type { Baseline, CheckIn } from "./baseline.ts";
import { category, highlights, type Item, type Plan } from "./report.ts";
import { clean, excerpt, project, type Work } from "./work.ts";

const group = {
  needs: "Needs you",
  ready: "Ready",
  test: "Test",
  release: "Release",
  done: "Done",
  unassessed: "Unassessed",
  sandbox: "Test workspaces",
} as const;
type Group = keyof typeof group;
const groups: Record<Item["category"], Group> = {
  blocker: "needs",
  decision: "needs",
  discussion: "needs",
  ready: "ready",
  test: "test",
  release: "release",
  done: "done",
  unassessed: "unassessed",
  sandbox: "sandbox",
};
// Keep the same cues on the private card, its detail view and the Home tab.
// Status words remain visible when a client does not render emoji.
const icon: Record<Item["category"], string> = {
  blocker: "🔴",
  decision: "🟠",
  discussion: "💬",
  ready: "🟢",
  test: "🧪",
  release: "🚀",
  done: "✅",
  unassessed: "⚪",
  sandbox: "🗂️",
};
const names: Record<Item["category"], string> = {
  blocker: "Blocked",
  decision: "Decision",
  discussion: "Discussion",
  ready: "Proposed work",
  test: "Ready to test · agent reported",
  release: "Release review · separate approval required",
  done: "Completed",
  unassessed: "Unassessed",
  sandbox: "Test workspaces",
};
export type Screen = {
  alert?: string;
  priority?: { order: number[]; at: number };
  group?: Group;
  page?: number;
  detail?: number;
  selected?: number[];
  command?: string;
  checkIn?: CheckIn;
};
type Action = { label: string; value: string; primary?: boolean };
type Section = { text?: string; note?: string; actions?: Action[]; rich?: string };
export type Presentation = {
  layout: { title: string; inline?: boolean; markdown?: boolean; sections: Section[] };
  home?: boolean;
  replace?: string;
};
const button = (label: string, screen: Screen, primary = false): Action => ({
  label,
  value: JSON.stringify(screen),
  primary,
});
const back = () => button("Overview", {});
const info = (i: Item) => names[i.category] + " · " + project(i.work) + " · " + i.work.source;
const headings: Record<Item["category"], readonly [string, string]> = {
  blocker: ["Needs input", "等待回覆"],
  decision: ["Decision", "需要決定"],
  discussion: ["Discussion", "需要討論"],
  ready: ["Suggested work", "建議工作"],
  test: ["Ready to test", "待測試"],
  release: ["Release review", "發佈審核"],
  done: ["Completed", "已完成"],
  sandbox: ["Test workspace", "測試工作區"],
  unassessed: ["Unassessed", "未評估"],
};
function priorityMessage(item: Item, index: number, total: number, why: string) {
  const zh = /\p{Script=Han}/u.test(item.action);
  const lead = zh
    ? (index === 0 ? "早安，" : "") +
      "這是今天第 " +
      (index + 1) +
      " 項重點（共 " +
      total +
      " 項）。"
    : (index === 0 ? "Good morning. " : "") + "Priority " + (index + 1) + " of " + total + ".";
  const tag = headings[item.category][zh ? 1 : 0];
  return [
    (index === 0 ? "☀️ " : "") + lead,
    "",
    "- " + icon[item.category] + " **" + tag + "**  " + item.action,
    "- 💡 **" + (zh ? "為何優先" : "Why now") + "**  " + why,
  ].join("\n");
}
const bold = (text: string) => "**" + text.replaceAll("**", "") + "**";
const pageSize = 4;

function coverage(missing: string[]) {
  const sources = new Map<string, string[]>();
  for (const name of missing) {
    const [source, ...rest] = name.split(" ");
    const details = sources.get(source!) ?? [];
    if (rest.length) details.push(rest.join(" "));
    sources.set(source!, details);
  }
  return clean(
    [...sources]
      .map(([name, parts]) => name + (parts.length ? " (" + parts.join(", ") + ")" : ""))
      .join(" · "),
    440,
  );
}
function summary(reason: string) {
  if (reason.length <= 110) return reason;
  const sentence = reason.match(/^.{20,108}?[.!?。！？](?:\s|$)/u)?.[0];
  if (sentence) return sentence.trim();
  return reason.slice(0, 108).replace(/\s+\S{0,22}$/u, "") + "…";
}

export type PendingDecision = { id: string; title: string; source: string };
export function decisionCard(items: PendingDecision[], id?: string) {
  const index = id === undefined ? 0 : items.findIndex((i) => i.id === id);
  const item = items[index];
  const title = item
    ? "Waiting for your decision · " + (index + 1) + " of " + items.length
    : "Decision update";
  const text = item
    ? item.title + "\nOpen " + item.source + " to answer the pending request."
    : "This request is no longer in the active list.";
  const actions: Action[] = [];
  if (index > 0) actions.push(button("Previous", { alert: items[index - 1]!.id }));
  if (items[index + 1]) actions.push(button("Next", { alert: items[index + 1]!.id }));
  // Even a single or cleared page can regain items after native coverage changes.
  actions.push(button("Refresh list", {}));
  return {
    text: title + "\n" + text,
    layout: {
      title,
      inline: true,
      markdown: true,
      sections: [
        {
          text: item
            ? title +
              ".\n\n- " +
              icon.blocker +
              " **Blocked**  " +
              item.title +
              "\n- 👉 **Next step**  Open " +
              item.source +
              " to answer the request."
            : text,
          actions,
        },
      ],
    },
  };
}

export function briefing(
  plan: Plan | undefined,
  hidden: (w: Work) => boolean,
  screen: Screen = {},
  notice?: string,
  home = false,
  week?: ReturnType<NonNullable<Baseline>["snapshot"]>,
) {
  const sections: Section[] = [];
  const finish = (title: string, inline = false) => ({
    layout: {
      title,
      inline,
      markdown: true,
      sections: sections.map(({ rich, ...row }) => (rich ? { ...row, text: rich } : row)),
    },
    text: [title, ...sections.flatMap((s) => [s.text, s.note])]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1890),
  });
  if (notice) sections.push({ text: notice });
  if (week && screen.checkIn) {
    const { day, offset = 0, checks } = screen.checkIn;
    const log = (label: string, checkIn: CheckIn) => button(label, { checkIn });
    if (day && week.active && week.elapsed.includes(day)) {
      if (checks === undefined) {
        sections.push({
          text: "How many times did you open an agent or runtime to check progress on " + day + "?",
          note: "Count manual visits outside this briefing. Zero means you did not check.",
        });
        for (const from of [offset, offset + 5])
          sections.push({
            actions: Array.from({ length: 5 }, (_, i) =>
              log(String(from + i), { day, checks: from + i }),
            ),
          });
        sections.push({
          actions: [
            back(),
            ...(offset > 0 ? [log("Lower", { day, offset: offset - 10 })] : []),
            ...(offset < 990 ? [log("More", { day, offset: offset + 10 })] : []),
          ],
        });
      } else {
        sections.push({
          text:
            day +
            " · " +
            checks +
            " manual checks\nDid you understand the day's priorities in three minutes?",
          actions: [
            log("Within 3 min", { day, checks, within: true }),
            log("Over 3 min", { day, checks, within: false }),
            button("Not sure", { command: "save checks", checkIn: { day, checks } }),
          ],
        });
        sections.push({ actions: [log("Change count", { day }), back()] });
      }
    } else {
      sections.push({ text: week.results });
      if (week.active)
        for (let i = 0; i < week.elapsed.length; i += 4)
          sections.push({
            actions: week.elapsed.slice(i, i + 4).map((d) => log(d.slice(5), { day: d })),
          });
      sections.push({ actions: [back()] });
    }
    return finish("Seven-day baseline");
  }
  const addLog = () => {
    if (!week?.active) return;
    const yesterday = week.elapsed.filter((d) => d < week.today).at(-1);
    sections.push({
      note: "Seven-day baseline · " + week.summary,
      actions: [
        ...(week.ended ? [] : [button("Log today", { checkIn: { day: week.today } })]),
        ...(yesterday ? [button("Log yesterday", { checkIn: { day: yesterday } })] : []),
        button("Results", { checkIn: {} }),
      ],
    });
  };
  if (!plan) {
    sections.push({
      text: "Your next briefing arrives at 09:00 Hong Kong time.",
      actions: [button("Prepare today’s plan", { command: "refresh" }, true)],
    });
    addLog();
    return finish("Team Manager");
  }
  const visible = plan.items.flatMap((item, i) =>
    hidden(item.work) ? [] : [{ ...item, n: i + 1 }],
  );
  const bucket = (g: Group) => visible.filter((i) => groups[i.category] === g);
  const { group: g, detail, priority } = screen;
  const returnToPriority = priority ? { priority } : {};
  const title = (name: string) => name + " · " + plan.day + " HKT";

  const selected =
    screen.selected?.filter((n) =>
      visible.some((i) => i.n === n && i.category === category.ready),
    ) ?? [];
  if (detail) {
    const i = visible.find((item) => item.n === detail);
    const list = { ...screen };
    delete list.detail;
    delete list.command;
    if (!i)
      sections.push({ text: "This item is no longer pending.", actions: [button("Back", list)] });
    else {
      sections.push({
        text: i.action + "\n" + i.reason,
        rich: icon[i.category] + " " + bold(i.action) + "\n\n" + i.reason,
        note: "#" + i.n + " · " + info(i),
      });
      const reply = excerpt(i.work.reply, 1700);
      if (reply)
        sections.push({
          text: "Latest reply\n" + reply,
          rich:
            "💬 " +
            bold(/\p{Script=Han}/u.test(reply) ? "最新回覆" : "Latest reply") +
            "\n\n" +
            reply,
        });
      if (i.category === category.blocker)
        sections.push({ text: "Open " + i.work.source + " to answer this request." });
      const command = (cmd: string) => ({ ...returnToPriority, command: cmd + " " + detail });
      sections.push({
        actions: [
          button("Compare options", { ...screen, ...command("Discuss") }, true),
          ...(i.category === category.sandbox ? [] : [button("Prioritize", command("Prioritize"))]),
          button("Defer to Monday", {
            ...returnToPriority,
            command: "Defer " + detail + " until next week",
          }),
          ...(i.category === category.blocker
            ? []
            : [button("Mark reviewed", command("Reviewed"))]),
        ],
      });
      const pick =
        i.category === category.ready && !selected.includes(detail) && selected.length < 10;
      sections.push({
        actions: [
          button("Back", list),
          ...(pick && priority ? [button("Start #" + detail, command("Start"), true)] : []),
          ...(pick && !priority
            ? [
                button("Select for work", {
                  ...list,
                  group: "ready",
                  selected: [...selected, detail],
                }),
              ]
            : []),
        ],
      });
    }
    return finish(title("Item #" + detail), !home);
  }
  if (g) {
    const items = bucket(g);
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    const page = Math.min(screen.page ?? 0, pages - 1);
    const list = { group: g, page, selected };
    if (!items.length) sections.push({ text: "Nothing left in this group." });
    for (const i of items.slice(page * pageSize, (page + 1) * pageSize)) {
      const actions = [button("Open #" + i.n, { ...list, detail: i.n })];
      if (i.category === category.ready) {
        const picked = selected.includes(i.n);
        if (picked || selected.length < 10)
          actions.push(
            button((picked ? "Remove #" : "Select #") + i.n, {
              ...list,
              selected: picked ? selected.filter((n) => n !== i.n) : [...selected, i.n],
            }),
          );
      }
      sections.push({
        text: "#" + i.n + "  " + i.action + "\n" + i.reason,
        rich: icon[i.category] + " #" + i.n + "  " + bold(i.action) + "\n" + i.reason,
        note: info(i),
        actions,
      });
    }
    if (selected.length)
      sections.push({
        text:
          "Selected for @engineering\n" +
          selected.map((n) => "#" + n + "  " + plan.items[n - 1]!.action).join("\n"),
        actions: [
          button(
            "Start selected (" + selected.length + ")",
            { command: "Start " + selected.join(", ") },
            true,
          ),
          button("Clear selection", { group: g, page }),
        ],
      });
    sections.push({
      note:
        "Page " +
        (page + 1) +
        " of " +
        pages +
        (g === "ready" ? " · Select up to 10 tasks. Only Start selected launches work." : ""),
      actions: [
        back(),
        ...(page > 0 ? [button("Previous", { ...list, page: page - 1 })] : []),
        ...(page + 1 < pages ? [button("Next", { ...list, page: page + 1 })] : []),
      ],
    });
    return finish(title(group[g] + " (" + items.length + ")"));
  }
  if (priority) {
    const { order, at } = priority;
    const active = order.map((n) => visible.find((i) => i.n === n));
    // Keep the original order and item numbers while the owner reviews this card.
    // A previous action or another chat may have removed one or more items.
    const index = active.findIndex((item, pos) => pos >= at && !!item);
    const item = active[index];
    const jump = (label: string, pos: number) => button(label, { priority: { order, at: pos } });
    const previous = active.findLastIndex(
      (entry, pos) => pos < (index < 0 ? order.length : index) && !!entry,
    );
    const next = active.findIndex((entry, pos) => pos > index && !!entry);
    if (item) {
      const why = plan.focus?.find((p) => p.number === item.n)?.why ?? item.reason;
      sections.push({
        text:
          "Priority " +
          (index + 1) +
          " of " +
          order.length +
          "  ·  #" +
          item.n +
          "\n" +
          item.action +
          "\n" +
          why,
        rich: priorityMessage(item, index, order.length, why),
        note: "#" + item.n + " · " + project(item.work) + " · " + item.work.source,
      });
    } else {
      sections.push({
        text:
          previous >= 0
            ? "End of this briefing. Earlier items are still available."
            : "You’ve handled the priorities in this briefing.",
      });
    }
    sections.push({
      actions: [
        ...(item
          ? [button("Review #" + item.n, { priority: { order, at: index }, detail: item.n }, true)]
          : []),
        ...(previous >= 0 ? [jump("Previous", previous)] : []),
        ...(item && next >= 0 ? [jump("Next", next)] : []),
        back(),
        ...(week?.active
          ? [
              week.ended
                ? button("Log yesterday", { checkIn: { day: week.elapsed.at(-1)! } })
                : button("Log today", { checkIn: { day: week.today } }),
            ]
          : []),
      ],
    });
    const note = modelNote(plan);
    if (note) sections.push({ note });
    if (plan.missing.length)
      sections.push({ note: "⚠️ Partial coverage · " + coverage(plan.missing) });
    if (week?.active && week.ended) sections.push({ note: "Seven-day baseline · " + week.summary });
    return finish(title("Good morning"), true);
  }
  const needs = bucket("needs");
  const focus = highlights(plan, hidden);
  const done = bucket("done");
  const keys = Object.keys(group) as Group[];
  const attention = needs.some((i) => i.category === category.blocker)
    ? icon.blocker
    : needs.some((i) => i.category === category.decision)
      ? icon.decision
      : icon.discussion;
  const counts: [number, string, string][] = [
    [needs.length, "need you", attention],
    [bucket("ready").length, "ready", icon.ready],
    [bucket("test").length, "to test", icon.test],
    [bucket("release").length, "for release review", icon.release],
    [done.length, "done", icon.done],
  ];
  const pending = bucket("unassessed").length;
  if (pending) counts.push([pending, "unassessed", icon.unassessed]);
  sections.push({
    text: counts.map(([n, label]) => n + " " + label).join("  ·  "),
    rich: counts
      .map(([n, label, symbol]) => (n ? symbol + " " : "") + n + " " + label)
      .join("  ·  "),
    note:
      (plan.changes
        ? "Since last plan · " +
          plan.changes.added +
          " new · " +
          plan.changes.updated +
          " updated\n"
        : "") + plan.other,
  });
  for (const [index, item] of focus.entries()) {
    sections.push({
      text:
        (index === 0 ? "First up" : String(index + 1)) +
        "  ·  #" +
        item.n +
        "  " +
        item.action +
        "\n" +
        summary(item.why),
      rich:
        icon[item.category] +
        " " +
        (index + 1) +
        ". " +
        bold(item.action) +
        "\n" +
        summary(item.why),
      note: "#" + item.n + " · " + info(item),
      actions: [
        button("Review #" + item.n, { detail: item.n }, index === 0),
        ...(index === 0
          ? [
              button("Compare options", { detail: item.n, command: "Discuss " + item.n }),
              button("Defer to Monday", { command: "Defer " + item.n + " until next week" }),
            ]
          : []),
      ],
    });
  }
  if (!focus.length && !needs.length && !bucket("unassessed").length && visible.length)
    sections.push({ text: "No decisions or proposed work need your attention." });
  if (done.length)
    sections.push({
      text:
        "Completed\n" +
        done
          .slice(0, 2)
          .map((i) => "• " + i.action)
          .join("\n") +
        (done.length > 2 ? "\n+ " + (done.length - 2) + " more" : ""),
      rich:
        icon.done +
        " **Completed (" +
        done.length +
        ")**\n\n" +
        done
          .slice(0, 2)
          .map((i) => "- " + i.action)
          .join("\n"),
    });
  if (!visible.length) sections.push({ text: "No pending decisions or new results found." });
  const note = modelNote(plan);
  if (note) sections.push({ note });
  if (plan.missing.length)
    sections.push({ note: "⚠️ Partial coverage · " + coverage(plan.missing) });
  if (!home && focus.length)
    sections.push({
      actions: [button("One at a time", { priority: { order: focus.map((i) => i.n), at: 0 } })],
    });
  const navigation = keys
    .filter((k) => bucket(k).length)
    .map((k) => button(group[k] + " (" + bucket(k).length + ")", { group: k }));
  for (let offset = 0; offset < navigation.length; offset += 5)
    sections.push({ actions: navigation.slice(offset, offset + 5) });
  addLog();
  if (home)
    sections.push({
      note: "Refreshing replaces this plan across your chats.",
      actions: [button("Refresh plan", { command: "refresh" })],
    });
  return finish(title(home ? "Today" : "Good morning"));
}
