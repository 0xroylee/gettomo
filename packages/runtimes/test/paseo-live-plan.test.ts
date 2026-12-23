import { expect, test } from "bun:test";
import {
  coverage,
  liveCoverageTracker,
  parseLiveTier,
  planProblems,
  scenarios,
} from "./paseo-live-plan.ts";

test("Paseo live plan covers every declaration with the expected outcome", () => {
  expect(planProblems()).toEqual([]);
});

test("plan catches duplicate scenarios and invalid smoke titles", () => {
  const planned = Object.values(scenarios);
  expect(planProblems([...planned, scenarios.smoke])).toContain("Duplicate scenario ID smoke");
  expect(
    planProblems(
      planned.map((scenario) =>
        scenario.id === "retries" ? { ...scenario, title: "smoke:foo" } : scenario,
      ),
    ),
  ).toContain("Smoke tier/title mismatch for retries");
  expect(planProblems([{ ...scenarios.smoke, title: "models" }, ...planned.slice(1)])).toContain(
    "Smoke tier/title mismatch for smoke",
  );
  expect(
    planProblems([{ ...scenarios.smoke, title: "smoke:  models" }, ...planned.slice(1)]),
  ).toContain("Invalid spacing or ID for smoke");
});

test("plan catches missing, unreachable and contradictory expectations", () => {
  const { models: _models, ...remaining } = coverage;
  expect(planProblems(undefined, remaining)).toContain("Missing expectation for models");
  expect(planProblems(undefined, { ...coverage, omitted: { kind: "run" } })).toContain(
    "Uncovered expectation for omitted",
  );
  expect(planProblems(undefined, { ...coverage, "invalid model": { kind: "run" } })).toContain(
    "Contradictory expectation for invalid model",
  );
});

test("full requires all four executions even when three scenarios are complete", () => {
  const tracker = liveCoverageTracker();
  const planned = Object.values(scenarios);
  for (const { id } of planned) tracker.register(id);
  expect(tracker.problems("full", false)).toEqual([]);
  expect(tracker.problems("smoke")).toEqual(["Missing scenario smoke"]);
  for (const { id, steps } of planned.slice(0, 3)) {
    tracker.executed(id);
    expect(tracker.scenarioProblems(id).length).toBeGreaterThan(0);
    for (const step of steps) {
      if (typeof step === "string") tracker.checked(id, step);
      else tracker.checked(id, step.entry, step.error);
    }
    expect(tracker.scenarioProblems(id)).toEqual([]);
  }
  expect(tracker.problems("focused")).toEqual([]);
  expect(tracker.problems("smoke")).toEqual([]);
  expect(tracker.problems("full")).toEqual(["Missing scenario pipeline"]);
});

test("exit-code contradictions fail both plan and runtime checks even in smoke or focused mode", () => {
  const planned = [
    {
      ...scenarios.smoke,
      steps: scenarios.smoke.steps.map((step) =>
        typeof step === "string" ? step : { ...step, error: 7 },
      ),
    },
    scenarios.retries,
    scenarios.crossHome,
    scenarios.pipeline,
  ];
  expect(planProblems(planned)).toContain("Contradictory expectation for invalid model");
  const tracker = liveCoverageTracker(planned);
  tracker.register("smoke");
  tracker.executed("smoke");
  tracker.checked("smoke", "invalid model", 2);
  const contradiction = "Unexpected exit 2 for invalid model in smoke (planned 7, declared 2)";
  expect(tracker.scenarioProblems("smoke")).toContain(contradiction);
  for (const tier of ["smoke", "focused"] as const) {
    expect(tracker.problems(tier)).toContain(contradiction);
    expect(tracker.problems(tier, false)).toContain("Contradictory expectation for invalid model");
  }
});

test("live tier defaults to full and validates explicit values", () => {
  expect(parseLiveTier(undefined)).toBe("full");
  for (const tier of ["full", "smoke", "focused"] as const) expect(parseLiveTier(tier)).toBe(tier);
  expect(() => parseLiveTier("")).toThrow("GETTOMO_LIVE_TIER");
  expect(() => parseLiveTier("fast")).toThrow("GETTOMO_LIVE_TIER");
});
