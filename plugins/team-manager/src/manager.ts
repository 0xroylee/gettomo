import { analyze, modelNote, teamName } from "./analysis.ts";
import { openBaseline } from "./baseline.ts";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import {
  briefing,
  decisionCard,
  type PendingDecision,
  type Presentation,
  type Screen,
} from "./briefing.ts";
import { discover } from "./discovery.ts";
import {
  category,
  held,
  highlights,
  render,
  report,
  prioritize,
  actionable,
  testCheckout,
  releaseAction,
  type Plan,
} from "./report.ts";
import {
  client,
  service,
  clean,
  excerpt,
  dayMs,
  digest,
  key,
  phase,
  retiredHost,
  retiredRuntime,
  revision,
  type Work,
  type Setup,
  type Network,
  type Receipt,
} from "./work.ts";

const stateVersion = 2;
type State = {
  version?: number;
  plan?: Plan;
  sent: Record<string, string>;
  alerts: Record<string, string[]>;
  pendingSlack?: PendingDecision[];
  deferred: Record<string, number>;
  reviewed: string[];
  started: Record<string, number>;
  priorities: string[];
  backlog: Plan["items"];
};
function retireSavedWork(state: State) {
  if ((state.version ?? 1) >= stateVersion) return false;
  state.version = stateVersion;
  const retired = new Set<string>();
  const keep = ({ work }: Plan["items"][number]) => {
    if (work.source !== retiredRuntime && !work.host.startsWith(retiredHost)) return true;
    retired.add(key(work));
    return false;
  };
  state.backlog = state.backlog.filter(keep);
  const plan = state.plan;
  if (plan) {
    // Legacy totals have no source attribution, even when the task list is empty.
    plan.other = "Refresh the plan for current runtime counts.";
    delete plan.changes;
    const numbers = new Map<number, number>();
    const items = plan.items.filter((item, index) => {
      if (!keep(item)) return false;
      numbers.set(index + 1, numbers.size + 1);
      return true;
    });
    if (items.length !== plan.items.length) {
      // Replies and card buttons address the old plan by position.
      plan.id = crypto.randomUUID();
      plan.items = items;
      if (plan.pinned) plan.pinned = plan.pinned.flatMap((n) => numbers.get(n) ?? []);
      if (plan.focus)
        plan.focus = plan.focus.flatMap((pick) => {
          const number = numbers.get(pick.number);
          return number ? [{ ...pick, number }] : [];
        });
    }
    plan.missing = plan.missing.filter((label) => !/^orca\b/i.test(label));
  }
  if (state.pendingSlack)
    state.pendingSlack = state.pendingSlack.filter((item) => {
      const id = item.id.split(":")[0]!;
      if (item.source === retiredRuntime) retired.add(id);
      return !retired.has(id);
    });
  if (retired.size)
    for (const [network, ids] of Object.entries(state.alerts))
      state.alerts[network] = ids.filter((id) => !retired.has(id.split(":")[0]!));
  return true;
}
const hongKong = (now: number) => new Date(now + 8 * 3600000);
const today = (now: number) => hongKong(now).toISOString().slice(0, 10);
const nextMonday = (now: number) =>
  Date.parse(today(now) + "T00:00:00+08:00") + (7 - ((hongKong(now).getUTCDay() + 6) % 7)) * dayMs;
const fresh = (): State => ({
  version: stateVersion,
  sent: {},
  alerts: {},
  deferred: {},
  reviewed: [],
  started: {},
  priorities: [],
  backlog: [],
});
const notice = (work: Work) => key(work) + ":" + (work.request ?? "blocked");
const notices = (work: Work) =>
  work.requestIds?.length ? work.requestIds.map((id) => key(work) + ":" + id) : [notice(work)];
const intent = {
  start: "start",
  defer: "defer",
  prioritize: "prioritize",
  reviewed: "reviewed",
} as const;
function parse(text: string, plan: Plan) {
  const actions = new Map<number, (typeof intent)[keyof typeof intent]>();
  const parts = text
    .trim()
    .replace(/[.!]$/, "")
    .split(/[.;]\s*/);
  for (const part of parts) {
    if (/^start all ready work$/i.test(part)) {
      for (const [i, item] of plan.items.entries())
        if (item.category === category.ready) {
          if (actions.has(i)) return;
          actions.set(i, intent.start);
        }
      continue;
    }
    const match =
      /^(start|defer|prioritize|reviewed)\s+([1-9]\d*(?:(?:\s*,\s*|\s+and\s+)[1-9]\d*)*)( until next week)?$/i.exec(
        part.trim(),
      );
    if (!match) return;
    const action = Object.values(intent).find((v) => v === match[1]!.toLowerCase());
    if (!action || !!match[3] !== (action === intent.defer)) return;
    for (const token of match[2]!.match(/\d+/g)!) {
      const index = Number(token) - 1;
      if (!plan.items[index] || actions.has(index)) return;
      actions.set(index, action);
    }
  }
  return actions;
}
type Deliver = (
  network: Network,
  text: string,
  context: string,
  buttons?: string[],
  presentation?: Presentation,
) => Promise<void | Receipt>;
export function manager(s: Setup, deliver: Deliver, coverage?: (work: Work) => Promise<string[]>) {
  const baseline = openBaseline(s.dataDir);
  const file = join(s.dataDir, "state.json");
  const state: State = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fresh();
  const save = () => {
    const next = file + "." + crypto.randomUUID();
    writeFileSync(next, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(next, file);
  };
  if (retireSavedWork(state)) save();
  const hidden = (w: Work) =>
    state.reviewed.includes(revision(w)) ||
    !!state.started[revision(w)] ||
    (state.deferred[key(w)] ?? 0) > Date.now();
  const hiddenInPlan = (w: Work) =>
    hidden(w) || (w.phase === phase.blocked && !!state.plan?.cleared?.includes(key(w)));
  const buttons = (plan: Plan) => [
    ...(plan.items.some((i) => i.category === category.ready && !hidden(i.work))
      ? ["Start all ready work"]
      : []),
    "Discuss",
    "Change priorities",
  ];
  async function prepare(now: number, force = false) {
    if (!force && state.plan?.day === today(now)) return state.plan;
    const previous = state.plan?.items ?? [];
    const retained = new Set(
      [...previous, ...state.backlog]
        .filter((i) => held(i) && !hidden(i.work))
        .map((i) => key(i.work)),
    );
    const inventory = await discover(s, now, true, retained);
    const result = await report(
      s,
      inventory,
      today(now),
      [...previous, ...state.backlog],
      hidden,
      state.plan,
    );
    state.backlog = [...state.backlog, ...previous].filter(
      (item, i, all) =>
        all.findLastIndex((other) => key(other.work) === key(item.work)) === i &&
        (state.deferred[key(item.work)] ?? 0) > now,
    );
    const rank = (w: Work) => {
      const index = state.priorities.indexOf(key(w));
      return index < 0 ? Infinity : index;
    };
    if (state.plan) {
      const known = new Map(previous.map((item) => [key(item.work), revision(item.work)]));
      result.changes = {
        added: result.items.filter((item) => !known.has(key(item.work))).length,
        updated: result.items.filter(
          (item) => known.has(key(item.work)) && known.get(key(item.work)) !== revision(item.work),
        ).length,
      };
    }
    result.items = result.items.toSorted((a, b) => rank(a.work) - rank(b.work));
    result.pinned = result.items.flatMap((item, i) =>
      Number.isFinite(rank(item.work)) ? [i + 1] : [],
    );
    await prioritize(s, result);
    state.plan = result;
    save();
    return result;
  }
  function show(
    plan: Plan | undefined,
    target: { home?: boolean; replace?: string },
    screen?: Screen,
    feedback?: string,
  ) {
    const { layout, text } = briefing(
      plan,
      hiddenInPlan,
      screen,
      feedback,
      target.home,
      baseline?.snapshot(today(Date.now())),
    );
    return deliver(service.slack, text, plan?.id ?? "empty", undefined, { layout, ...target });
  }
  function morning(n: Network, plan: Plan) {
    if (n === service.slack && s.layouts) {
      const order = highlights(plan, hiddenInPlan).map((i) => i.n);
      return show(plan, {}, order.length ? { priority: { order, at: 0 } } : {});
    }
    return deliver(n, render(plan, hiddenInPlan), plan.id, buttons(plan));
  }
  function showDecision(id?: string, replace?: string) {
    const { text, layout } = decisionCard(state.pendingSlack ?? [], id);
    return deliver(service.slack, text, "alert", undefined, {
      layout,
      ...(replace ? { replace } : {}),
    });
  }
  async function interact(
    target: { home?: boolean; replace?: string },
    context?: string,
    action?: string,
  ) {
    const now = Date.now();
    const plan = state.plan?.day === today(now) ? state.plan : undefined;
    if (!action) return show(plan, target);
    if (context === "alert" && target.replace) {
      const { alert } = JSON.parse(action) as Screen;
      return showDecision(alert, target.replace);
    }
    if (context !== (plan?.id ?? "empty"))
      return show(plan, target, {}, "The plan has changed. No action taken.");
    // Only the host can return a value from an issued control, never a chat message.
    const { command, ...screen } = JSON.parse(action) as Screen;
    if (screen.checkIn) {
      if (screen.checkIn.within !== undefined || command === "save checks") {
        const saved = baseline?.record(today(now), screen.checkIn);
        return show(
          plan,
          target,
          { checkIn: {} },
          saved ? "Saved for " + screen.checkIn.day + "." : "Could not save this entry.",
        );
      }
      return show(plan, target, screen);
    }
    if (command === "refresh") {
      await show(plan, target, {}, "Checking your projects…");
      try {
        return show(await prepare(now, true), target);
      } catch {
        return show(
          plan,
          target,
          {},
          "Could not refresh the plan. Check your runtimes and try again.",
        );
      }
    }
    if (!plan) return show(plan, target);
    if (command?.startsWith("Start "))
      await show(plan, target, screen, "Checking the selected tasks before starting…");
    if (command?.startsWith("Discuss "))
      await show(plan, target, screen, "Asking the team for options…");
    const result = command ? await apply(plan, command, now) : undefined;
    return show(plan, target, screen, result);
  }
  async function tick(online: Network[]) {
    if (!online.length) return;
    const now = Date.now();
    const due = online.filter(
      (n) => hongKong(now).getUTCHours() >= 9 && (state.sent[n] ?? "") < today(now),
    );
    if (due.length) {
      const plan = await prepare(
        now,
        state.plan?.day === today(now) && !Object.values(state.sent).includes(today(now)),
      );
      for (const n of due) {
        state.sent[n] = plan.day;
        if (n === service.slack) delete state.pendingSlack;
        state.alerts[n] = plan.items
          .filter((i) => i.category === category.blocker)
          .flatMap((i) => notices(i.work));
        save();
        const result = await morning(n, plan);
        if (n === service.slack && result === "sent") baseline?.delivery(plan.day);
        if (result === "offline") {
          delete state.sent[n];
          delete state.alerts[n];
          save();
        }
      }
      return;
    }
    const inventory = await discover(s, now, false);
    // Clear a saved blocker only on positive evidence. Missing sources and
    // unknown runtime state cannot prove that the user has answered it.
    const plan = state.plan;
    if (plan?.day === today(now)) {
      const cleared = new Set(plan.cleared ?? []);
      for (const item of plan.items) {
        if (item.category !== category.blocker) continue;
        const id = key(item.work);
        const live = inventory.items.find((w) => key(w) === id);
        if (!live || live.phase === phase.unknown) continue;
        if (live.phase === phase.blocked && notice(live) === notice(item.work)) cleared.delete(id);
        else cleared.add(id);
      }
      if (digest(plan.cleared ?? []) !== digest([...cleared])) {
        plan.cleared = [...cleared];
        save();
      }
    }
    const blocked = inventory.items.filter(
      (w) => w.phase === phase.blocked && !testCheckout(w) && !hidden(w),
    );
    for (const n of online) {
      const prior = state.alerts[n] ?? [];
      const outstanding = await Promise.all(
        blocked.map(async (work) => {
          const covered =
            n === service.slack && work.requestIds?.length && coverage
              ? await coverage(work).catch(() => [])
              : [];
          const live = notices(work);
          const ids = live.filter((_, index) => !covered.includes(work.requestIds?.[index] ?? ""));
          return { work, ids, live };
        }),
      );
      const freshBlocks = outstanding
        .filter(
          ({ work, ids }) => !prior.includes(notice(work)) && ids.some((id) => !prior.includes(id)),
        )
        .map(({ work }) => work);
      // Card coverage affects visibility, not whether a fallback was already
      // delivered. Forget that delivery only when the request resolves.
      const visible = outstanding.flatMap((item) => item.ids);
      const ids = outstanding.flatMap(({ live, ids: uncovered }) =>
        live.filter((id) => prior.includes(id) || uncovered.includes(id)),
      );
      for (const old of prior) {
        if (ids.includes(old)) continue;
        const work = inventory.items.find((w) => old.startsWith(key(w) + ":"));
        if (work?.phase === phase.unknown || (!work && inventory.missing.length)) {
          ids.push(old);
          visible.push(old);
        }
      }
      const interactive = n === service.slack && s.layouts;
      let changed = digest(prior) !== digest(ids);
      state.alerts[n] = ids;
      if (interactive) {
        // A previously reminded request can return to the pager without
        // becoming a new notification after temporary card coverage.
        const pending = new Map<string, PendingDecision>();
        const add = (work: Work) => {
          const id = key(work);
          if (!pending.has(id))
            pending.set(id, {
              id,
              title: clean(work.title) || "Pending request",
              source: work.source,
            });
        };
        for (const work of freshBlocks) add(work);
        for (const item of state.pendingSlack ?? []) {
          const group = item.id.split(":")[0]!;
          if (!pending.has(group) && visible.some((id) => id.startsWith(group + ":")))
            pending.set(group, item);
        }
        for (const { work, ids: uncovered } of outstanding) if (uncovered.length) add(work);
        const next = [...pending.values()];
        changed ||= digest(state.pendingSlack ?? []) !== digest(next);
        state.pendingSlack = next;
      }
      if (changed) save();
      if (interactive && freshBlocks.length) {
        if ((await showDecision()) === "offline") {
          state.alerts[n] = prior;
          save();
        }
        continue;
      }
      if (freshBlocks.length) {
        const heading = "Waiting for your decision (" + freshBlocks.length + ")";
        const details = freshBlocks.slice(0, 10).map((w) => clean(w.title) + " · open " + w.source);
        if (
          (await deliver(
            n,
            [
              heading,
              ...details,
              "Check the pending request in its runtime. Send /tomo today refresh for a new plan.",
            ].join("\n"),
            "alert",
          )) === "offline"
        ) {
          state.alerts[n] = prior;
          save();
        }
      }
    }
  }
  async function reply(network: Network, text: string, context?: string) {
    const now = Date.now();
    if (
      !context &&
      network === service.slack &&
      s.layouts &&
      baseline &&
      /^baseline$/i.test(text.trim())
    ) {
      return show(state.plan?.day === today(now) ? state.plan : undefined, {}, { checkIn: {} });
    }
    if (!context && /^(?:refresh)?$/i.test(text.trim())) {
      const plan = await prepare(now, !!text.trim());
      return morning(network, plan);
    }
    const plan = state.plan;
    if (!plan || context !== plan.id || plan.day !== today(now))
      return deliver(
        network,
        "Open the current plan with /tomo today before making changes.",
        "expired",
      );
    const response = await apply(plan, text, now);
    if (network === service.slack && s.layouts && /^discuss \d+/i.test(text))
      return deliver(network, response, plan.id, undefined, {
        layout: {
          title: "Discussion",
          inline: true,
          markdown: true,
          sections: [{ text: response }],
        },
      });
    return deliver(network, response, plan.id);
  }
  async function apply(plan: Plan, text: string, now: number) {
    if (text === "Discuss")
      return "Reply with Discuss and an item number, for example “Discuss 1 What are the trade-offs?”";
    if (text === "Change priorities")
      return "Reply with “Prioritize 2” or “Defer 3 until next week”.";
    const page = /^page (\d+)$/i.exec(text);
    if (page) return render(plan, hiddenInPlan, Number(page[1]));
    const discussion = /^discuss (\d+)(?:\s+([\s\S]*))?$/i.exec(text);
    if (discussion) {
      const item = plan.items[Number(discussion[1]) - 1];
      if (!item) return "Unknown item. Send /tomo today.";
      const question =
        "Team Manager discussion. Give options and a recommendation only. Do not use tools or start work.\n" +
        JSON.stringify([item.action, item.reason, clean(item.work.reply, 1000), discussion[2]]);
      try {
        const answer = await analyze(s, plan, question, "discuss-" + digest([plan.id, question]));
        const label = modelNote(plan);
        const response = excerpt(answer, 1700) || "No recommendation returned. No work started.";
        return label ? label + "\n" + response : response;
      } catch {
        return (modelNote(plan) ?? "Analysis unavailable.") + " No work started.";
      } finally {
        save();
      }
    }
    const actions = parse(text, plan);
    if (!actions?.size)
      return "No changes. Reply with item numbers, for example “Start 1 and 2. Defer 3 until next week.”";
    const current = [...actions.values()].includes(intent.start)
      ? await discover(s, now, true, new Set(plan.items.map((item) => key(item.work))))
      : undefined;
    const output: string[] = [];
    for (const [index, action] of actions) {
      const item = plan.items[index]!;
      const w = item.work;
      const id = key(w);
      const version = revision(w);
      const number = index + 1;
      if (state.started[version]) {
        output.push("Already claimed " + number + ". Check team runs.");
        continue;
      }
      if (action === intent.defer) {
        state.deferred[id] = nextMonday(now);
        output.push("📅 Deferred " + number + " until next week.");
      } else if (action === intent.reviewed) {
        state.reviewed.push(version);
        output.push("✅ Reviewed " + number + ".");
      } else if (action === intent.prioritize) {
        state.priorities = [id, ...state.priorities.filter((x) => x !== id)];
        output.push("📌 Prioritized " + number + " for the next plan.");
      } else {
        if (
          hidden(w) ||
          item.category !== category.ready ||
          !actionable(w) ||
          releaseAction.test(item.action) ||
          !current?.items.some((x) => revision(x) === version)
        ) {
          output.push("Skipped " + number + " · unavailable, changed or requires review.");
          continue;
        }
        try {
          const team = await client(s, w).teams.retrieve(teamName);
          state.started[version] = 0;
          save();
          const run = await team.run(
            "Work on this owner-approved task only. Do not deploy, publish, merge or release.\n" +
              item.action,
            { idempotencyKey: "manager-" + version, wait: false },
          );
          state.started[version] = run.id;
          baseline?.started(today(Date.now()));
          output.push("Task " + number + " · run #" + run.id + " (" + run.status + ").");
        } catch {
          output.push("Could not confirm " + number + ". Check team runs before retrying.");
        }
      }
      save();
    }
    return output.join("\n").slice(0, 1800);
  }
  return { tick, reply, interact };
}
