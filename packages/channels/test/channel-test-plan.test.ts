import { expect, test } from "bun:test";
import { CHANNEL_COMMANDS } from "../src/config.ts";
import {
  cliScenarios,
  expectError,
  planProblems,
  runs,
  runsCapability,
  skip,
  slackOnlyRefusals,
  trackScenario,
} from "./channel-test-plan.ts";

test("the channel plan covers canonical commands and transport scenarios", () => {
  expect(planProblems()).toEqual([]);
});

test("the plan catches an undeclared command", () => {
  expect(planProblems({ slack: { status: { options: [] } } }, {}, [])).toEqual([
    "Undeclared command slack status",
  ]);
});

test("the plan catches a scenario reaching a skip", () => {
  expect(
    planProblems({}, { click: skip("human only") }, [{ name: "smoke", steps: ["click"] }]),
  ).toEqual(["smoke reaches skipped entry click"]);
});

test("the plan catches an uncovered run", () => {
  expect(planProblems({}, { "slack live delivery": runsCapability }, [])).toEqual([
    "Uncovered run entry slack live delivery",
  ]);
});

test("the plan requires every error step to match the declared refusal", () => {
  const refusal = { entry: "refusal", error: 403 };
  for (const steps of [
    ["refusal"],
    [{ ...refusal, error: 401 }],
    ["refusal", refusal],
    [{ ...refusal, error: 401 }, refusal],
  ]) {
    expect(planProblems({}, { refusal: expectError(403) }, [{ name: "smoke", steps }])).toEqual([
      "refusal must be reached only by error-expecting steps for 403",
    ]);
  }
});

test("the plan rejects error-only and mixed outcomes for a declared run", () => {
  for (const steps of [
    [{ entry: "slack status", error: 2 }],
    ["slack status", { entry: "slack status", error: 2 }],
  ]) {
    expect(
      planProblems({ slack: { status: { options: [] } } }, { "slack status": runs }, [
        { name: "CLI", steps },
      ]),
    ).toEqual(["slack status must be reached only by run steps"]);
  }
});

test("the plan rejects a stale run after removing canonical Slack approvals", () => {
  const commands = structuredClone(CHANNEL_COMMANDS);
  const slack = Object.fromEntries(
    Object.entries(commands.slack).filter(([action]) => action !== "approvals"),
  );
  expect(planProblems({ ...commands, slack })).toEqual([
    "Non-canonical command declared to run slack approvals",
  ]);
});

test("the plan rejects a stale refusal after adding canonical Discord approvals", () => {
  expect(
    planProblems({
      ...CHANNEL_COMMANDS,
      discord: { ...CHANNEL_COMMANDS.discord, approvals: { options: [] } },
    }),
  ).toEqual(["Canonical command must run discord approvals"]);
});

test("command observation requires execution of the specific option", () => {
  const coverage = trackScenario(cliScenarios.slack);
  coverage.command(["slack", "bind", "C11", "max"]);
  expect(coverage.problems("full")).not.toContain("Missing slack bind");
  expect(coverage.problems("full")).toContain("Missing slack bind --share-results");
  expect(coverage.problems("observed")).toEqual([]);
  coverage.command(["slack", "bind", "C11", "max", "--share-results"]);
  expect(coverage.problems("full")).not.toContain("Missing slack bind --share-results");
});

test.each([
  { check: "approvals", problem: "discord approvals must return error 2 but ran successfully" },
  { check: { entry: "bind", error: 2 }, problem: "discord bind must run but returned error 2" },
  {
    check: { entry: "approvals", error: 4 },
    problem: "discord approvals must return error 2 but returned 4",
  },
  {
    check: "live human owner mention",
    problem: "Observed skipped entry discord live human owner mention",
  },
  { check: "unknown", problem: "Observed undeclared entry discord unknown" },
])("runtime coverage reports $problem even after complete coverage", ({ check, problem }) => {
  const coverage = trackScenario(cliScenarios.discord);
  for (const args of [
    ["connect", "--owner", "777", "--dm", "max"],
    ["disconnect"],
    ["status"],
    ["bind", "222", "max"],
    ["unbind", "222"],
    ["connect", "--friend", "max"],
    ["disconnect", "--friend", "max"],
    ["bind", "222", "max", "--activity", "summary"],
    ["bind", "222", "max", "--share-results"],
    ["suggestions", "off"],
    ["briefing", "00:00", "--space"],
    ["briefing", "off"],
  ])
    coverage.command(["discord", ...args]);
  for (const step of slackOnlyRefusals)
    coverage.command(["discord", ...step.args], step.error, "refusal");
  expect(coverage.problems("full")).toEqual([]);

  coverage.checked(check);
  expect(coverage.problems("observed")).toEqual([problem]);
  expect(coverage.problems("full")).toEqual([problem]);
});

test.each([
  { executed: 2, scope: "full" },
  { executed: 1, scope: "observed" },
] as const)(
  "coverage uses $scope scope after $executed of two tests run",
  ({ executed, scope }) => {
    const status = "discord status";
    const coverage = trackScenario({ ...cliScenarios.discord, steps: [status] });
    coverage.register();
    coverage.register();
    for (let index = 0; index < executed; index++) coverage.executed();
    expect(coverage.scope()).toBe(scope);
    const missing = scope === "full" ? ["Missing " + status] : [];
    expect(coverage.problems(coverage.scope())).toEqual(missing);
    coverage.command(["discord", "status"]);
    expect(coverage.problems(coverage.scope())).toEqual([]);
    coverage.command(["discord", "status"], 2);
    expect(coverage.problems(coverage.scope())).toEqual([
      status + " must run but returned error 2",
    ]);
  },
);

test("a CLI usage error credits only the executed refusal entry", () => {
  const expected = { entry: "discord approvals", error: 2 };
  const coverage = trackScenario({ ...cliScenarios.discord, steps: [expected] });
  coverage.command(["discord", "bind", "222", "max"], 2, "refusal");
  expect(coverage.problems("full")).toEqual([
    "discord bind must run but returned error 2",
    "Missing discord approvals refusal 2",
  ]);
  coverage.command(["discord", ...slackOnlyRefusals[0]!.args], 2, "refusal");
  expect(coverage.problems("full")).toEqual(["discord bind must run but returned error 2"]);
});
