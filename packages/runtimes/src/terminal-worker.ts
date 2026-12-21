import { isAbsolute } from "node:path";
import { checksum, openTerminalStore, uuid, handoffMs, type Turn } from "./terminal-store.ts";

export const fingerprint = (turn: Turn, bin: string) =>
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
      ]),
    )
    .digest("hex");

function parseCodex(stdout: string) {
  let session: string | undefined,
    text: string | undefined,
    done = false;
  for (const line of stdout.trim().split("\n")) {
    const event = JSON.parse(line);
    if (event.type === "thread.started") {
      if (session) throw new Error();
      session = event.thread_id;
    }
    if (event.type === "turn.failed" || event.type === "error") throw new Error();
    if (
      event.type === "item.completed" &&
      event.item?.type === "agent_message" &&
      (!event.item.phase || event.item.phase === "final_answer")
    )
      text = event.item.text;
    if (event.type === "turn.completed") done = true;
  }
  if (!done) throw new Error();
  return { session, text };
}

async function execute(turn: Turn, bin: string) {
  const [provider, model] = turn.model.split("/");
  if (!model || (provider !== "codex" && provider !== "claude")) throw new Error();
  const args =
    provider === "codex"
      ? [
          "exec",
          "--sandbox",
          "read-only",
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
          "Read,Glob,Grep",
          "--permission-mode",
          "dontAsk",
          "--setting-sources",
          "user",
          "--strict-mcp-config",
          ...(turn.session ? ["--resume", turn.session] : ["--session-id", turn.agent]),
        ];
  // Only the provider receives the prompt, via stdin. Neither raw errors nor
  // terminal output are a source of task results.
  const child = Bun.spawn([bin, ...args], {
    cwd: turn.cwd,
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
  return answer;
}

function parseClaude(out: string): { session: string; text: string } {
  const event = JSON.parse(out);
  if (event.type !== "result" || event.subtype !== "success" || event.is_error !== false)
    throw new Error();
  return { session: event.session_id, text: event.result };
}

export async function runTerminalWorker(args: string[]) {
  const [kind, path, scope, ticket, bin, digest] = args;
  if (
    args.length !== 6 ||
    !scope ||
    !/^[a-f0-9]{24}$/.test(scope) ||
    (kind !== "orca" && kind !== "herdr" && kind !== "rex") ||
    !path ||
    !isAbsolute(path) ||
    !ticket ||
    !uuid.test(ticket) ||
    !bin ||
    !isAbsolute(bin)
  )
    return 2;
  const store = openTerminalStore(path, kind, scope, false);
  const { db } = store;
  try {
    const turn = db
      .transaction(() => {
        const row = store.ticket(ticket);
        if (
          !row ||
          row.state !== "queued" ||
          store.latest(row.agent)?.ticket !== ticket ||
          fingerprint(row, bin) !== digest ||
          Date.now() - row.created > handoffMs
        )
          return null;
        const updated = Date.now();
        db.run(
          "UPDATE turns SET state='running',updated=?,integrity=? WHERE ticket=? AND state='queued'",
          [updated, checksum({ ...row, state: "running", updated }), ticket],
        );
        return row;
      })
      .immediate();
    if (!turn) return 1;
    console.log("Friends · " + turn.title + " · " + turn.model);
    const answer = await execute(turn, bin).catch(() => null);
    store.verify();
    db.transaction(() => {
      const current = store.ticket(ticket);
      if (!current || current.state !== "running" || fingerprint(current, bin) !== digest)
        throw new Error();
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
        ? "Reply saved. Use friends resume to collect it."
        : "No verified reply. Inspect this task locally.",
    );
    return answer ? 0 : 1;
  } finally {
    db.close();
  }
}
