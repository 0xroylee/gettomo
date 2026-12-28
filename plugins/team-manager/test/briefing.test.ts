import { quotaReset } from "../src/analysis.ts";
import { expect, test } from "bun:test";
import { runtime } from "@gettomo/sdk";
import { briefing, type Screen } from "../src/briefing.ts";
import { category, type Plan, type Item } from "../src/report.ts";
import { phase } from "../src/work.ts";

function sample() {
  const plan: Plan = {
    id: "plan",
    day: "2026-12-27",
    other: "2 running",
    missing: ["orca agent", "orca terminal"],
    items: [],
  };
  function add(kind: Item["category"], count: number) {
    for (let index = 0; index < count; index++) {
      const id = String(plan.items.length + 1);
      plan.items.push({
        work: {
          id,
          source: runtime.paseo,
          host: "",
          cwd: "/tmp/project",
          title: "Title " + id,
          reply: "Evidence " + id,
          updated: "",
          phase: phase.finished,
        },
        category: kind,
        action: "Action " + id,
        reason: "Reason " + id,
        priority: 1,
      });
    }
  }
  add(category.ready, 9);
  add(category.test, 2);
  add(category.decision, 5);
  add(category.discussion, 2);
  add(category.done, 35);
  return plan;
}
function press(card: ReturnType<typeof briefing>, label: string): Screen {
  const action = card.layout.sections
    .flatMap((section) => section.actions ?? [])
    .find((a) => a.label === label);
  expect(action).toBeDefined();
  return JSON.parse(action!.value);
}
test("a long plan puts the top three decisions and their reasons above the full lists", () => {
  const plan = sample();
  const card = briefing(plan, () => false);
  expect(card.text).toContain("Action 12\nReason 12");
  expect(card.text).toContain("Action 13\nReason 13");
  expect(card.text).toContain("Action 14\nReason 14");
  expect(card.text).not.toContain("Action 15\nReason 15");
  expect(card.text).toContain("Action 19");
  expect(card.text.match(/orca/g)).toHaveLength(1);
  expect(card.text).not.toContain("Action 53");
  expect(card.text).not.toContain("Page ");
  expect(press(card, "Needs you (7)").group).toBe("needs");
  expect(press(card, "Done (35)").group).toBe("done");
  const detail = briefing(plan, () => false, press(card, "Review #12"));
  expect(detail.text).toContain("Evidence 12");
  expect(press(detail, "Compare options").command).toBe("Discuss 12");
  expect(press(detail, "Prioritize").command).toBe("Prioritize 12");
  expect(press(detail, "Defer to Monday").command).toBe("Defer 12 until next week");
  expect(JSON.stringify(detail.layout)).not.toContain("Start selected");
});
test("selection persists across pages and drops work already handled in another chat", () => {
  const plan = sample();
  let screen: Screen = {};
  for (const label of ["Ready (9)", "Select #1", "Next", "Select #5", "Next", "Select #9"]) {
    screen = press(
      briefing(plan, () => false, screen),
      label,
    );
    expect(screen.command).toBeUndefined();
  }
  expect(
    press(
      briefing(plan, () => false, screen),
      "Start selected (3)",
    ).command,
  ).toBe("Start 1, 5, 9");
  const changed = briefing(plan, (w) => w.id === "5", screen);
  expect(press(changed, "Start selected (2)").command).toBe("Start 1, 9");
  expect(changed.text).not.toContain("Action 5");
});

test("blockers and owner priorities outrank model suggestions without renumbering or repeating work", () => {
  const plan = sample();
  plan.items[8]!.category = category.blocker;
  plan.pinned = [6];
  plan.focus = [
    { number: 12, why: "Unblocks checkout" },
    { number: 13, why: "Unblocks sign-in" },
  ];
  const selected = (hidden: string[]) =>
    briefing(plan, (w) => hidden.includes(w.id))
      .layout.sections.flatMap((section) => section.actions ?? [])
      .map((b) => b.label)
      .filter((l) => l.startsWith("Review #"));
  expect(selected([])).toEqual(["Review #9", "Review #6", "Review #12"]);
  expect(selected(["9", "12"])).toEqual(["Review #6", "Review #13", "Review #14"]);
  plan.items[12]!.action = plan.items[11]!.action;
  expect(selected(["6", "9"])).toEqual(["Review #12", "Review #14", "Review #15"]);
  expect(selected(plan.items.map((i) => i.work.id))).toHaveLength(0);
});

test("quota exhaustion keeps only unchanged assessments and labels new work separately", async () => {
  const { report, prioritize } = await import("../src/report.ts");
  const plan = sample();
  const now = Date.now();
  const retryAt = quotaReset(
    "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 36h24m24s.",
    now,
  );
  expect(retryAt).toBe(now + (36 * 3600 + 24 * 60 + 24) * 1000);
  const old = plan.items.slice(0, 5);
  const inventory = {
    items: old.map((i, n) => (n === 1 ? { ...i.work, reply: "Changed" } : i.work)),
    missing: [],
  };
  const setup = {
    entry: "/missing",
    dataDir: "",
    home: "",
    cwd: "",
    channels: [],
    runtime: runtime.scripted,
    paseoUrl: "",
  };
  const result = await report(setup, inventory, plan.day, old, () => false, { retryAt: retryAt! });
  await prioritize(setup, result);
  expect(result.items.filter((i) => i.category === category.ready)).toHaveLength(4);
  expect(result.items.find((i) => i.work.id === "2")?.category).toBe(category.unassessed);
  const card = briefing(result, () => false);
  expect(card.text).toContain("0 need you");
  expect(card.text).toContain("Model quota");
  expect(press(card, "Unassessed (1)").group).toBe("unassessed");
  expect(
    card.layout.sections.flatMap((s) => s.actions ?? []).every((b) => b.label !== "Review #5"),
  ).toBe(true);
});
test("the fallback keeps related crash reports in the list without using all three focus slots", () => {
  const plan = sample();
  plan.items[11]!.action = "Assess daemon crash-before-send risk";
  plan.items[12]!.action = "Review intake-crash recovery limits";
  plan.items[13]!.action = "Decide how to handle daemon pre-send crash reply loss";
  const card = briefing(plan, () => false);
  expect(card.text).toContain("Assess daemon");
  expect(card.text).not.toContain("intake-crash");
  expect(card.text).toContain("Action 15");
  expect(press(card, "Needs you (7)").group).toBe("needs");
});

test("GetTomo temporary checkouts stay readable outside the owner's priorities and safe-start list", async () => {
  const { report, highlights } = await import("../src/report.ts");
  const original = sample().items.slice(0, 3);
  original[0]!.work.cwd = "/private/tmp/gettomo-pilot-abcdef/checkout";
  original[1]!.work.cwd = "/tmp/gettomo-live-123abc/checkout/project";
  original[2]!.work.cwd = "/Users/me/gettomo-pilot-abcdef/checkout";
  const setup = {
    entry: "/missing",
    dataDir: "",
    home: "",
    cwd: "",
    channels: [],
    runtime: runtime.scripted,
    paseoUrl: "",
  };
  const result = await report(
    setup,
    { items: original.map((i) => i.work), missing: [] },
    "2026-12-27",
    original,
    () => false,
    { retryAt: Date.now() + 60000 },
  );
  expect(highlights(result, () => false).map((i) => i.work.id)).toEqual(["3"]);
  expect(result.items.filter((i) => i.category === category.ready)).toHaveLength(1);
  const card = briefing(result, () => false);
  expect(press(card, "Test workspaces (2)").group).toBe("sandbox");
  expect(card.text).not.toContain("Action 1");
});

test("a DM shows one ranked priority, skips handled items and reaches a quiet end", () => {
  const plan = sample();
  plan.focus = [
    { number: 13, why: "Unblocks testing" },
    { number: 1, why: "Prepare the release" },
    { number: 14, why: "Confirm the design" },
  ];
  const screen = { priority: { order: [13, 1, 14], at: 0 } };
  const first = briefing(plan, () => false, screen);
  expect(first.text).toContain("Priority 1 of 3");
  expect(first.text).toContain("Unblocks testing");
  expect(first.text).not.toContain("Action 14");
  expect(first.text).not.toContain("Action 19");
  const second = briefing(plan, () => false, press(first, "Next"));
  expect(second.text).toContain("Priority 2 of 3");
  expect(press(second, "Previous").priority?.at).toBe(0);
  const detail = briefing(plan, () => false, press(second, "Review #1"));
  expect(press(detail, "Back").priority?.at).toBe(1);
  const approval = press(detail, "Start #1");
  expect(approval.command).toBe("Start 1");
  const third = briefing(plan, (w) => w.id === "1", approval);
  expect(third.text).toContain("Priority 3 of 3");
  expect(press(third, "Previous").priority?.at).toBe(0);
  const last = briefing(plan, () => false, press(third, "Review #14"));
  const done = briefing(plan, () => true, press(last, "Defer to Monday"));
  expect(done.text).toContain("handled the priorities");
  expect(JSON.stringify(done.layout)).not.toContain("Review #");
});

test("Slack leads with a short Chinese summary and native Markdown while keeping the plain-text fallback", () => {
  const plan = sample();
  const item = plan.items[0]!;
  item.action = "驗證晨報";
  item.reason = "確認排序";
  item.work.reply =
    "\n---\n\n**測試**\r\n\r\n- [x] `result`\n- [ ] follow up\n\n```ts\n  const ok = true\n```";
  const card = briefing(plan, () => false, { priority: { order: [1, 2], at: 0 } });
  expect(card.layout.inline).toBe(true);
  expect(card.layout.sections[0]?.text).toContain(
    "\n\n- 🟢 **建議工作**  驗證晨報\n- 💡 **為何優先**  確認排序",
  );
  expect(card.text).toContain("Priority 1 of 2");
  expect(card.text).not.toContain("**");
  const detail = briefing(plan, () => false, press(card, "Review #1"));
  expect(detail.layout.sections[1]?.text).toBe(
    "💬 **最新回覆**\n\n**測試**\n\n- [x] `result`\n- [ ] follow up\n\n```ts\n  const ok = true\n```",
  );
});

test("color cues follow the current status, with a text label and no repeated greeting on Next", () => {
  const plan = sample();
  plan.items[11]!.category = category.blocker;
  const first = briefing(plan, () => false, { priority: { order: [12, 10], at: 0 } });
  expect(first.layout.sections[0]?.text).toContain("🔴 **Needs input**");
  expect(first.layout.sections[0]?.text).toContain("☀️ Good morning.");
  const next = briefing(plan, () => false, press(first, "Next"));
  expect(next.layout.sections[0]?.text).toContain("🧪 **Ready to test**");
  expect(next.layout.sections[0]?.text).not.toContain("☀️");
  expect(next.layout.sections[0]?.text).not.toContain("🔴");
  const home = briefing(plan, () => false, {}, undefined, true);
  expect(home.layout.sections[0]?.text).toContain("✅ 35 done");
  expect(home.layout.sections[0]?.text).not.toContain("🚀 0");
  expect(home.layout.sections[0]?.text).toContain("🔴 7 need you");
});
