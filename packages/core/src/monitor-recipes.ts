import { FriendsError } from "./errors.ts";
export const monitorRecipe = {
  run: "github-run",
  prChecks: "github-pr-checks",
  deployment: "github-deployment",
  script: "script",
} as const;
export type MonitorRecipe = (typeof monitorRecipe)[keyof typeof monitorRecipe];
export type MonitorCheck =
  | { recipe: typeof monitorRecipe.run; args: { repo: string; run: number } }
  | { recipe: typeof monitorRecipe.prChecks; args: { repo: string; pr: number } }
  | { recipe: typeof monitorRecipe.deployment; args: { repo: string; deployment: number } }
  | { recipe: typeof monitorRecipe.script; args: { name: string; args: readonly string[] } };
export const checkState = { pending: "pending", succeeded: "succeeded", failed: "failed" } as const;
export type CheckResult =
  { state: (typeof checkState)[keyof typeof checkState]; text: string } | { error: string };
export const monitorLimits = {
  interval: 60,
  minInterval: 30,
  maxInterval: 3600,
  lifetime: 7200,
  minLifetime: 60,
  maxLifetime: 86400,
  active: 20,
  parallel: 2,
  errors: 5,
  timeoutMs: 30000,
  bytes: 65536,
  text: 500,
  title: 120,
} as const;

function invalid(message: string): never {
  throw new FriendsError({ code: "invalid", message });
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function monitorId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    invalid(label + " must be a positive integer");
  return value;
}
/** CLI positionals and Slack watch commands use the same recipe arguments. */
export function parseMonitorCheck(
  recipe: string,
  [first, ...rest]: readonly string[],
): MonitorCheck {
  if (recipe === monitorRecipe.script)
    return validateMonitorCheck(recipe, { name: first, args: rest });
  const field =
    recipe === monitorRecipe.run
      ? "run"
      : recipe === monitorRecipe.prChecks
        ? "pr"
        : recipe === monitorRecipe.deployment
          ? "deployment"
          : undefined;
  if (!field) throw new FriendsError({ code: "usage", message: "Unknown monitor recipe" });
  const [id] = rest;
  if (
    rest.length !== 1 ||
    !id ||
    !/^\d+$/.test(id) ||
    !Number.isSafeInteger(Number(id)) ||
    Number(id) < 1
  )
    throw new FriendsError({ code: "usage", message: "Expected repo and a positive integer ID" });
  return validateMonitorCheck(recipe, { repo: first, [field]: Number(id) });
}

export function validateMonitorCheck(recipe: string, args: unknown): MonitorCheck {
  if (!Object.values<string>(monitorRecipe).includes(recipe)) invalid("Unknown monitor recipe");
  if (!record(args)) invalid("Expected recipe arguments");
  const exact = (a: string, b: string) => {
    if (!Object.hasOwn(args, a) || !Object.hasOwn(args, b) || Object.keys(args).length !== 2)
      invalid("Expected only " + a + " and " + b);
  };
  if (recipe === monitorRecipe.script) {
    exact("name", "args");
    const name = args["name"],
      values = args["args"];
    if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name))
      invalid("Invalid script name");
    if (
      !Array.isArray(values) ||
      values.length > 8 ||
      [...values].some(
        (v) =>
          typeof v !== "string" ||
          v.startsWith("-") ||
          v.includes("\0") ||
          Array.from(v).length > 200,
      )
    )
      invalid("Use at most 8 script arguments of up to 200 characters without NUL or leading '-'");
    return { recipe, args: { name, args: [...values] } };
  }
  const repo = args["repo"];
  if (
    typeof repo !== "string" ||
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/.test(repo)
  )
    invalid("Invalid repo, expected owner/name");
  switch (recipe) {
    case monitorRecipe.run:
      exact("repo", "run");
      return { recipe, args: { repo, run: monitorId(args["run"], "run") } };
    case monitorRecipe.prChecks:
      exact("repo", "pr");
      return { recipe, args: { repo, pr: monitorId(args["pr"], "pr") } };
    case monitorRecipe.deployment:
      exact("repo", "deployment");
      return { recipe, args: { repo, deployment: monitorId(args["deployment"], "deployment") } };
    default:
      return invalid("Unknown monitor recipe");
  }
}
export function monitorArguments({ recipe, args }: MonitorCheck): readonly string[] {
  switch (recipe) {
    case monitorRecipe.run:
      return ["run", "view", String(args.run), "--repo", args.repo, "--json", "status,conclusion"];
    case monitorRecipe.prChecks:
      return ["pr", "checks", String(args.pr), "--repo", args.repo, "--json", "bucket"];
    case monitorRecipe.deployment:
      return ["api", `/repos/${args.repo}/deployments/${args.deployment}/statuses?per_page=1`];
    case monitorRecipe.script:
      return args.args;
  }
}

const bucket = {
  pass: "pass",
  fail: "fail",
  cancel: "cancel",
  pending: "pending",
  skip: "skipping",
} as const;
const deployment = {
  pending: "pending",
  queued: "queued",
  running: "in_progress",
  success: "success",
  failure: "failure",
  error: "error",
  inactive: "inactive",
} as const;
const malformed = { error: "Invalid check JSON or unknown state" };
function parseOutput(recipe: MonitorRecipe, stdout: string): CheckResult {
  let data: unknown;
  try {
    data = JSON.parse(
      recipe === monitorRecipe.script
        ? (stdout.split(/\r?\n/).findLast((line) => line.length > 0) ?? "")
        : stdout,
    );
  } catch {
    return malformed;
  }
  const { pending, succeeded, failed } = checkState;
  switch (recipe) {
    case monitorRecipe.script: {
      if (!record(data)) return malformed;
      const state = data["state"],
        text = data["text"];
      return (state === pending || state === succeeded || state === failed) &&
        typeof text === "string"
        ? { state, text: Array.from(text).slice(0, monitorLimits.text).join("") }
        : malformed;
    }
    case monitorRecipe.run: {
      if (!record(data)) return malformed;
      const status = data["status"],
        conclusion = data["conclusion"];
      if (status === "completed") {
        if (typeof conclusion !== "string" || !conclusion.trim()) return malformed;
        return {
          state: conclusion === "success" ? succeeded : failed,
          text: Array.from(conclusion).slice(0, monitorLimits.text).join(""),
        };
      }
      return typeof status === "string" &&
        ["queued", "requested", "waiting", "pending", "in_progress"].includes(status)
        ? { state: pending, text: status }
        : malformed;
    }
    case monitorRecipe.prChecks: {
      if (!Array.isArray(data)) return malformed;
      const buckets = data.map((row) => (record(row) ? row["bucket"] : null));
      if (buckets.some((b) => typeof b !== "string" || !Object.values<string>(bucket).includes(b)))
        return malformed;
      if (!buckets.length) return { state: pending, text: "No checks yet" };
      if (buckets.includes(bucket.pending)) return { state: pending, text: "Checks pending" };
      const failure = buckets.find((b) => b === bucket.fail || b === bucket.cancel);
      return failure
        ? { state: failed, text: "Check: " + String(failure) }
        : { state: succeeded, text: "All checks passed or skipped" };
    }
    case monitorRecipe.deployment: {
      if (!Array.isArray(data)) return malformed;
      if (!data.length) return { state: pending, text: "No status yet" };
      const latest: unknown = data[0];
      const text = record(latest) && latest["state"];
      if (typeof text !== "string" || !Object.values<string>(deployment).includes(text))
        return malformed;
      return {
        state:
          text === deployment.success
            ? succeeded
            : [deployment.queued, deployment.running, deployment.pending].some((s) => s === text)
              ? pending
              : failed,
        text,
      };
    }
  }
}

export function parseMonitorResult(
  recipe: MonitorRecipe,
  stdout: string,
  code: number | null = 0,
  stderr = "",
): CheckResult {
  // gh pr checks also uses nonzero statuses for ordinary check outcomes.
  if (recipe === monitorRecipe.prChecks) {
    if (code === 1 && /^no checks reported on the /i.test(stderr.trim()))
      return { state: checkState.pending, text: "No checks yet" };
    if (code === 8 || code === 1) {
      const parsed = parseOutput(recipe, stdout);
      if (
        "state" in parsed &&
        (parsed.state === checkState.pending || parsed.state === checkState.failed)
      )
        return parsed;
    }
  }
  if (code !== 0)
    return {
      error:
        `Check exited ${code ?? "by signal"}` +
        (recipe !== monitorRecipe.script ? ". Check repository access and gh auth login" : ""),
    };
  return parseOutput(recipe, stdout);
}
