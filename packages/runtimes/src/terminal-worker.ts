import { hostname } from "node:os";
import { isTerminalHost } from "./terminal-host.ts";
import { isAbsolute } from "node:path";
import { checksum, openTerminalStore, uuid, handoffMs, type Turn } from "./terminal-store.ts";
import { withoutGitLocation } from "@gettomo/platform";
import { verifyWorktree } from "./worktree.ts";

export const profileScope = (settings: string) =>
  new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([hostname(), settings]))
    .digest("hex")
    .slice(0, 24);
export const fingerprint = (turn: Turn, bin: string, workdir: string | null) =>
  new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        turn.ticket,
        turn.message,
        turn.agent,
        turn.host,
        turn.model,
        turn.cwd,
        turn.session,
        turn.prompt,
        bin,
        turn.access,
        workdir,
      ]),
    )
    .digest("hex");

function parseCodex(stdout: string) {
  let started = false;
  let session: string | undefined,
    text: string | undefined,
    done = false;
  for (const line of stdout.trim().split("\n")) {
    const event = JSON.parse(line);
    if (done) throw new Error();
    if (event.type === "turn.started") {
      if (started || !session) throw new Error();
      started = true;
    }
    if (event.type === "thread.started") {
      if (session) throw new Error();
      session = event.thread_id;
    }
    if (event.type === "turn.failed" || event.type === "error") throw new Error();
    if (
      event.type === "item.completed" &&
      event.item?.type === "agent_message" &&
      (!event.item.phase || event.item.phase === "final_answer")
    ) {
      if (!started || text !== undefined) throw new Error();
      text = event.item.text;
    }
    if (event.type === "turn.completed") done = true;
  }
  if (!done || !started) throw new Error();
  return { session, text };
}

// Each turn passes its recorded access. Codex applies --sandbox on every
// resumed run and Claude Code applies --tools and the permission mode on every
// run, so an earlier editable turn never widens a later one.
async function execute(turn: Turn, bin: string, env: NodeJS.ProcessEnv, workdir: string | null) {
  const [provider, model] = turn.model.split("/");
  if (!model || (provider !== "codex" && provider !== "claude")) throw new Error();
  const edit = turn.access === "edit";
  if (edit !== (workdir !== null)) throw new Error();
  const args =
    provider === "codex"
      ? [
          "exec",
          "--sandbox",
          edit ? "workspace-write" : "read-only",
          "--skip-git-repo-check",
          "--json",
          "--model",
          model,
          ...(turn.session ? ["resume", turn.session] : []),
          "-",
        ]
      : [
          "--print",
          "--output-format",
          "json",
          "--model",
          model,
          "--tools",
          edit ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep",
          "--permission-mode",
          // Accepts edits inside the working directory only. Others are denied.
          edit ? "acceptEdits" : "dontAsk",
          "--setting-sources",
          "user",
          "--strict-mcp-config",
          ...(turn.session ? ["--resume", turn.session] : ["--session-id", turn.agent]),
        ];
  // Only the provider receives the prompt, via stdin. Neither raw errors nor
  // terminal output are a source of task results.
  const child = Bun.spawn([bin, ...args], {
    env: edit ? withoutGitLocation(env) : env,
    cwd: workdir ?? turn.cwd,
    stdin: new Blob([turn.prompt]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (code !== 0) throw new Error();
  const answer = provider === "codex" ? parseCodex(out) : parseClaude(out);
  if (
    typeof answer.session !== "string" ||
    !uuid.test(answer.session) ||
    typeof answer.text !== "string" ||
    !answer.text.trim() ||
    (turn.session && answer.session !== turn.session) ||
    (provider === "claude" && answer.session !== (turn.session ?? turn.agent))
  )
    throw new Error();
  return { session: answer.session, text: answer.text };
}

function parseClaude(out: string): { session: string; text: string } {
  const event = JSON.parse(out);
  if (event.type !== "result" || event.subtype !== "success" || event.is_error !== false)
    throw new Error();
  return { session: event.session_id, text: event.result };
}

export async function runTerminalWorker(args: string[]) {
  const [kind, path, settings, ticket, bin, digest] = args;
  if (
    args.length !== 6 ||
    !settings ||
    !kind ||
    !isTerminalHost(kind) ||
    !path ||
    !isAbsolute(path) ||
    !ticket ||
    !uuid.test(ticket) ||
    !bin ||
    !isAbsolute(bin)
  )
    return 2;
  // Terminal managers may restore a different login environment. Pin the
  // initiating profile paths without copying credentials into launch commands.
  const profile = JSON.parse(Buffer.from(settings, "base64url").toString());
  const env = { ...process.env };
  for (const [key, value] of [
    ["HOME", profile.home],
    ["CODEX_HOME", profile.codex],
    ["CLAUDE_CONFIG_DIR", profile.claude],
  ] as const) {
    if (value === undefined && key !== "HOME") {
      delete env[key];
      continue;
    }
    if (typeof value !== "string" || !isAbsolute(value)) return 2;
    env[key] = value;
  }
  const store = openTerminalStore(path, kind, profileScope(settings), false);
  const { db } = store;
  try {
    let refused = false;
    const job = db
      .transaction(() => {
        const row = store.ticket(ticket);
        const tree = row ? store.worktree(row.agent) : null;
        if (
          !row ||
          row.state !== "queued" ||
          store.latest(row.agent)?.ticket !== ticket ||
          (row.access === "edit") !== (tree !== null) ||
          fingerprint(row, bin, row.access === "edit" ? tree!.path : null) !== digest ||
          Date.now() - row.created > handoffMs
        )
          return null;
        // Check the directory on disk under the claim lock, right before claiming.
        // A refusal leaves the turn queued, so the CLI revokes the handoff.
        try {
          if (row.access === "edit") verifyWorktree(env, tree!);
        } catch {
          refused = true;
          return null;
        }
        const updated = Date.now();
        db.run(
          "UPDATE turns SET state='running',updated=?,integrity=? WHERE ticket=? AND state='queued'",
          [updated, checksum({ ...row, state: "running", updated }), ticket],
        );
        return { row, tree: row.access === "edit" ? tree : null };
      })
      .immediate();
    if (!job) {
      if (refused) console.log("The session worktree is missing or changed. Nothing ran.");
      return 1;
    }
    const { row: turn, tree } = job;
    try {
      db.transaction(() => store.clearUnclaimedStart(turn.agent, turn.message)).immediate();
    } catch {
      // Preserve damaged panel bookkeeping without aborting a claimed worker turn.
    }
    const workdir = tree?.path ?? null;
    console.log("GetTomo · " + turn.title + " · " + turn.model);
    if (tree) console.log("Edits stay in " + tree.path);
    let answer = await execute(turn, bin, env, workdir).catch(() => null);
    store.verify();
    db.transaction(() => {
      const current = store.ticket(ticket);
      if (!current || current.state !== "running" || fingerprint(current, bin, workdir) !== digest)
        throw new Error();
      if (
        answer &&
        db
          .query("SELECT 1 FROM turns WHERE session=? AND agent<>? LIMIT 1")
          .get(answer.session, current.agent)
      )
        answer = null;
      const next: Turn = {
        ...current,
        state: answer ? "completed" : "failed",
        session: answer?.session ?? turn.session,
        result:
          answer?.text ??
          "Provider did not return a verified reply. Check the local CLI and session.",
        prompt: "",
        updated: Date.now(),
      };
      db.run(
        "UPDATE turns SET state=?,session=?,result=?,prompt='',updated=?,integrity=? WHERE ticket=? AND state='running'",
        [next.state, next.session, next.result, next.updated, checksum(next), ticket],
      );
    }).immediate();
    console.log(
      answer
        ? "Reply saved. Use gettomo resume to collect it."
        : "No verified reply. Inspect this task locally.",
    );
    return answer ? 0 : 1;
  } finally {
    db.close();
  }
}
