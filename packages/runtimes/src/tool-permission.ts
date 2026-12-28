import type { ToolPermission, TurnRef } from "@gettomo/core";

export interface ToolRequest {
  readonly kind: string;
  readonly name: string;
  readonly id: string;
  readonly actions?: readonly unknown[] | undefined;
  readonly input?: unknown;
}

const prQueries = {
  diff: "Read a GitHub PR diff",
  checks: "Check GitHub PR CI results",
  view: "Read GitHub PR details",
} as const;

// Only describe impact for a complete, recognised invocation. A script may
// suggest a topic, but it must keep the unverified-operation warning.
function preview(request: ToolRequest): ToolPermission["preview"] {
  if (request.name !== "CodexBash" && request.name !== "Bash") return;
  const input = request.input;
  if (!input || typeof input !== "object" || !("command" in input)) return;
  if (Object.keys(input).some((key) => key !== "command" && key !== "cwd")) return;
  const { command } = input;
  if (typeof command !== "string" || command.length > 4096) return;
  const line = /^\/bin\/(?:zsh|bash) -lc '([^']+)'$/.exec(command)?.[1] ?? command;
  const pr =
    /^(?:rtk proxy )?gh pr (list|view|diff|checks)( [1-9]\d*)?(?: (?:-R|--repo) [A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?(.*)$/.exec(
      line,
    );
  if (!pr) {
    if (line.includes("gh api ") && /branches\/[^/\s]+\/protection/.test(line))
      return { summary: "Script mentions GitHub branch protection" };
    if (
      line.includes("gh api graphql") &&
      line.includes("latestReviews") &&
      line.includes("statusCheckRollup")
    )
      return { summary: "Script mentions PR reviews and CI" };
    if (
      line.includes("git ") &&
      line.includes(" clone ") &&
      line.includes(" fetch ") &&
      line.includes("refs/pull/")
    )
      return { summary: "Script mentions cloning a repository and fetching PRs" };
    return;
  }
  const [, operation, number, flags = ""] = pr;
  const impact = "Read query · No merge requested";
  if (operation === "diff" || operation === "view" || operation === "checks") {
    if (
      !number ||
      (flags && (operation === "diff" || !/^ --json [A-Za-z]+(?:,[A-Za-z]+)*$/.test(flags)))
    )
      return;
    return { summary: prQueries[operation], impact };
  }
  const list =
    /^(?: --state open)?(?: --limit [1-9]\d*)?(?: --json ([A-Za-z]+(?:,[A-Za-z]+)*))?$/.exec(flags);
  if (number || !list) return;
  const fields = list[1]?.split(",") ?? [];
  const checks = [
    ...(fields.includes("reviewDecision") ? ["reviews"] : []),
    ...(fields.includes("statusCheckRollup") ? ["CI"] : []),
    ...(fields.includes("mergeable") || fields.includes("mergeStateStatus")
      ? ["mergeability"]
      : []),
  ];
  return {
    summary: "List open GitHub PRs" + (checks.length ? " and check " + checks.join(", ") : ""),
    impact,
  };
}

// Providers that require form answers, persistent grants, or custom action
// semantics stay in Paseo. The opaque fingerprint changes with any argument.
function toolPermission(turn: TurnRef, request: ToolRequest): ToolPermission | null {
  if (request.kind !== "tool" || !request.id || !/^[-A-Za-z0-9_:.]{1,96}$/.test(request.name))
    return null;
  if (request.actions?.length) return null;
  const fingerprint = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([turn, request]))
    .digest("hex");
  const details = preview(request);
  return { id: request.id, name: request.name, fingerprint, ...(details && { preview: details }) };
}

export function toolPermissions(turn: TurnRef, requests: readonly ToolRequest[]) {
  // Paseo answers by ID. Even a second, unsupported request with the same
  // ID would make the destination ambiguous.
  if (new Set(requests.map((request) => request.id)).size !== requests.length) return null;
  return requests.map((request) => toolPermission(turn, request)).filter((tool) => tool !== null);
}
