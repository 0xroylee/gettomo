import { repository, review, type Snapshot } from "./github.ts";
import { lstatSync } from "node:fs";
import { join } from "node:path";

declare const self: Worker;
const api = 1;
const kind = {
  init: "init",
  ready: "ready",
  ping: "ping",
  pong: "pong",
  message: "message",
  post: "post",
  receipt: "receipt",
  checkBinding: "checkBinding",
} as const;
const action = {
  allow: "allow",
  deny: "deny",
  end: "end",
  refresh: "refresh",
  next: "next",
  previous: "previous",
} as const;
const slack = "slack";
const lifetime = 600_000;
type Button = { label: string; value: (typeof action)[keyof typeof action]; primary?: boolean };
type Scope = { repo: string; expires: number; snapshot?: Snapshot; page: number };
type EventData = {
  api: number;
  kind: string;
  network: string;
  id: string;
  context?: string;
  action?: string;
  replace?: string;
  text: string;
  outcome?: string;
  dataDir?: string;
  activationFile?: string;
  checkBinding?: boolean;
};
const sessions = new Map<string, Scope>();
const receipts = new Map<string, (ok: boolean) => void>();
function request(message: object) {
  const id = crypto.randomUUID();
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      receipts.delete(id);
      resolve(ok);
    };
    const timeout = setTimeout(() => finish(false), 15000);
    receipts.set(id, finish);
    self.postMessage({ api, id, network: slack, ...message }, []);
  });
}
// The CLI atomically replaces the registration on enable or disable.
// Inspect file identity only, never its contents or any GetTomo database.
function registration(file: string) {
  try {
    const stat = lstatSync(file, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.ctimeNs].join("/") : undefined;
  } catch {
    return undefined;
  }
}
let binding: { check?: () => Promise<boolean>; active: () => boolean } = { active: () => false };
function post(
  title: string,
  body: string,
  buttons: Button[] = [],
  replace?: string,
  scope?: Scope,
) {
  if (title.length > 120) {
    body = title + "\n" + body;
    title = "GitHub PR review";
  }
  const context = crypto.randomUUID();
  if (scope) {
    if (sessions.size >= 64) sessions.delete(sessions.keys().next().value!);
    sessions.set(context, scope);
  }
  return request({
    kind: kind.post,
    context,
    replace,
    text: title + "\n" + body,
    layout: { title, sections: [{ text: body, actions: buttons }] },
  }).then((ok) => {
    if (!ok) sessions.delete(context);
    return ok;
  });
}
const usage = "In this DM, send /tomo prs owner/repository to start a new review.";
async function handle(m: EventData) {
  for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key);
  if (m.context === undefined) {
    const repo = repository(m.text);
    if (!repo) return post("GitHub PR review", usage);
    return post(
      "🔎 Review open PRs · " + repo,
      "Read public GitHub metadata, reviews, CI and branch rules for up to 100 open PRs in this repository. Refresh the same revisions for 10 minutes.\n\nNo checkout, local tests, writes, merges or deployment. Only this private chat receives the report.",
      [
        { label: "Allow this review", value: action.allow, primary: true },
        { label: "Deny", value: action.deny },
      ],
      undefined,
      { repo, expires: Date.now() + lifetime, page: 0 },
    );
  }
  if (!m.action || !m.replace) return;
  const scope = sessions.get(m.context);
  if (!scope) return post("Review expired", usage, [], m.replace);
  // Consume before the first await. Neither a text reply nor a second click
  // can repeat or extend this consent.
  sessions.delete(m.context);
  if (m.action === action.deny || m.action === action.end)
    return post("Review closed · " + scope.repo, "No further reads are authorized.", [], m.replace);
  if (
    (m.action === action.allow && !scope.snapshot) ||
    (m.action === action.refresh && scope.snapshot)
  ) {
    if (
      !(await post(
        "Reading " + scope.repo,
        "Checking GitHub metadata for the approved revisions…",
        [],
        m.replace,
      ))
    )
      return;
    if (scope.expires <= Date.now()) return post("Review expired", usage, [], m.replace);
    try {
      scope.snapshot = await review(scope.repo, scope.snapshot, scope.expires, fetch, binding);
      scope.page = 0;
    } catch {
      return post(
        "Review unavailable · " + scope.repo,
        "GitHub could not verify this snapshot. Check repository access or API limits. " + usage,
        [],
        m.replace,
      );
    }
  } else if (m.action === action.next) scope.page++;
  else if (m.action === action.previous) scope.page--;
  else return;
  const result = scope.snapshot;
  if (!result) return;
  const page = result.pages[scope.page];
  if (!page) return;
  if (!result.heads.length) return post("GitHub · " + scope.repo, page, [], m.replace);
  const buttons: Button[] = [];
  if (scope.page > 0) buttons.push({ label: "Previous", value: action.previous });
  if (scope.page + 1 < result.pages.length) buttons.push({ label: "Next", value: action.next });
  buttons.push(
    { label: "Refresh status", value: action.refresh },
    { label: "End review", value: action.end },
  );
  return post("GitHub · " + scope.repo, page, buttons, m.replace, scope);
}
self.addEventListener("message", ({ data: m }: MessageEvent<EventData>) => {
  if (m.api !== api) return;
  if (m.kind === kind.init && m.dataDir) {
    // Protocol 1 hosts before checkBinding also rotate this file.
    const file = m.activationFile ?? join(m.dataDir, "..", "installed.json");
    const initial = registration(file);
    binding = {
      ...(m.checkBinding ? { check: () => request({ kind: kind.checkBinding }) } : {}),
      active: () => !!initial && registration(file) === initial,
    };
    self.postMessage({ api, kind: kind.ready }, []);
  }
  if (m.kind === kind.ping) self.postMessage({ api, kind: kind.pong }, []);
  if (m.kind === kind.receipt) receipts.get(m.id)?.(m.outcome === "sent");
  if (m.kind === kind.message && m.network === slack) void handle(m);
});
