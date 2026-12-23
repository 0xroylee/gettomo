type Expectation = { kind: "run" } | { kind: "expect-error"; code: number };
type Step = string | { entry: string; error: number };
const stepName = (step: Step) => (typeof step === "string" ? step : step.entry);

type Scenario = {
  id: string;
  tier: "smoke" | "full";
  title: string;
  steps: readonly Step[];
};

export const scenarios = {
  smoke: {
    id: "smoke",
    tier: "smoke",
    title: "smoke: models validation, delegation, synthesis, discovery, route preview and resume",
    steps: [
      "models",
      { entry: "invalid model", error: 2 },
      "delegation and synthesis",
      "discovery and route preview",
      "resume",
    ],
  },
  retries: {
    id: "retries",
    tier: "full",
    title: "retries and session linking: concurrent request ID, link and direct reuse",
    steps: ["concurrent retry", "session linking", "direct reuse"],
  },
  crossHome: {
    id: "cross-home",
    tier: "full",
    title:
      "cross-home safety: advancing a session from another home leaves earlier no-wait unconfirmed",
    steps: ["cross-home advance", { entry: "unconfirmed collection", error: 5 }],
  },
  pipeline: {
    id: "pipeline",
    tier: "full",
    title:
      "multi-worker DAG pipeline: independent workers feeding a dependent worker and synthesis",
    steps: ["DAG and synthesis", "memory isolation"],
  },
} as const satisfies Record<string, Scenario>;

const run = { kind: "run" } as const;
export const coverage: Readonly<Record<string, Expectation>> = {
  models: run,
  "invalid model": { kind: "expect-error", code: 2 },
  "delegation and synthesis": run,
  "discovery and route preview": run,
  resume: run,
  "concurrent retry": run,
  "session linking": run,
  "direct reuse": run,
  "cross-home advance": run,
  "unconfirmed collection": { kind: "expect-error", code: 5 },
  "DAG and synthesis": run,
  "memory isolation": run,
};

const plannedScenarios = Object.values(scenarios);
const spaced = (value: string) => /^\S+(?: \S+)*$/u.test(value);
const lookup = (declared: Readonly<Record<string, Expectation>>, entry: string) =>
  Object.hasOwn(declared, entry) ? declared[entry] : undefined;

export function planProblems(
  planned: readonly Scenario[] = plannedScenarios,
  declared: Readonly<Record<string, Expectation>> = coverage,
): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const titles = new Set<string>();
  const steps = new Set<string>();
  for (const { id, title, tier, steps: entries } of planned) {
    if (ids.has(id)) problems.push("Duplicate scenario ID " + id);
    if (titles.has(title)) problems.push("Duplicate scenario title " + title);
    ids.add(id);
    titles.add(title);
    if (!/^[a-z]+(?:-[a-z]+)*$/u.test(id) || !spaced(title))
      problems.push("Invalid spacing or ID for " + id);
    if (tier === "smoke" ? !title.startsWith("smoke: ") : title.startsWith("smoke:"))
      problems.push("Smoke tier/title mismatch for " + id);
    if (!entries.length) problems.push("No coverage declared for " + id);
    for (const step of entries) {
      const entry = stepName(step);
      if (steps.has(entry)) problems.push("Duplicate coverage step " + entry);
      steps.add(entry);
      const expectation = lookup(declared, entry);
      if (!expectation) problems.push("Missing expectation for " + entry);
      else if (
        typeof step === "string"
          ? expectation.kind !== "run"
          : expectation.kind !== "expect-error" || expectation.code !== step.error
      ) {
        problems.push("Contradictory expectation for " + entry);
      }
    }
  }
  if (planned.filter(({ tier }) => tier === "smoke").length !== 1)
    problems.push("Expected one smoke scenario.");
  for (const [entry, expectation] of Object.entries(declared)) {
    if (!spaced(entry)) problems.push("Invalid coverage spacing for " + entry);
    if (!steps.has(entry)) problems.push("Uncovered expectation for " + entry);
    if (
      expectation.kind === "expect-error" &&
      (!Number.isInteger(expectation.code) || expectation.code <= 0)
    ) {
      problems.push("Invalid error expectation for " + entry);
    }
  }
  return problems;
}

type LiveTier = "full" | "smoke" | "focused";

export function parseLiveTier(value: string | undefined): LiveTier {
  if (value === undefined) return "full";
  if (value === "full" || value === "smoke" || value === "focused") return value;
  throw new Error("GETTOMO_LIVE_TIER must be full, smoke, or focused.");
}

export function liveCoverageTracker(
  planned: readonly Scenario[] = plannedScenarios,
  declared: Readonly<Record<string, Expectation>> = coverage,
) {
  const registered = new Set<string>();
  const executed = new Set<string>();
  const observed = new Map<string, Set<string>>();
  const issues = new Map<string, Set<string>>();

  function issue(id: string, message: string) {
    const messages = issues.get(id) ?? new Set<string>();
    messages.add(message);
    issues.set(id, messages);
  }

  return {
    register(id: string) {
      if (registered.has(id)) throw new Error("Duplicate live test registration " + id);
      if (!planned.some((scenario) => scenario.id === id))
        throw new Error("Unplanned live test " + id);
      registered.add(id);
    },
    executed(id: string) {
      if (!registered.has(id)) throw new Error("Unregistered live test " + id);
      executed.add(id);
    },
    checked(id: string, entry: string, code = 0) {
      const scenario = planned.find((item) => item.id === id);
      const step = scenario?.steps.find((item) => stepName(item) === entry);
      const expectation = lookup(declared, entry);
      if (step === undefined || !expectation || !executed.has(id)) {
        issue(id, "Unexpected observation " + entry + " in " + id);
        return;
      }
      const plannedCode = typeof step === "string" ? 0 : step.error;
      const declaredCode = expectation.kind === "run" ? 0 : expectation.code;
      if (code !== plannedCode || code !== declaredCode) {
        issue(
          id,
          "Unexpected exit " +
            code +
            " for " +
            entry +
            " in " +
            id +
            " (planned " +
            plannedCode +
            ", declared " +
            declaredCode +
            ")",
        );
        return;
      }
      const entries = observed.get(id) ?? new Set<string>();
      entries.add(entry);
      observed.set(id, entries);
    },
    scenarioProblems(id: string) {
      const problems = [...(issues.get(id) ?? [])];
      const scenario = planned.find((item) => item.id === id);
      for (const step of scenario?.steps ?? []) {
        const entry = stepName(step);
        if (!observed.get(id)?.has(entry))
          problems.push("Missing observation " + entry + " in " + id);
      }
      return problems;
    },
    problems(tier: LiveTier, enabled = true) {
      const problems = [
        ...planProblems(planned, declared),
        ...[...issues.values()].flatMap((messages) => [...messages]),
      ];
      if (enabled) {
        for (const scenario of planned) {
          if (
            (tier === "full" || (tier === "smoke" && scenario.tier === "smoke")) &&
            !executed.has(scenario.id)
          )
            problems.push("Missing scenario " + scenario.id);
        }
      }
      return problems;
    },
  };
}

if (import.meta.main) {
  const problems = planProblems();
  console.log("Tier   Scenario");
  for (const { tier, title } of plannedScenarios) console.log(tier.padEnd(7) + title);
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exitCode = 1;
}
