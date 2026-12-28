import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Run, type RunStatus, runStatus } from "@gettomo/sdk";
import version from "./package.json";
import { type Connection, hasFinalAnswer, investigators, team } from "./team.ts";

export const command = {
  report: "report",
  show: "show",
  resume: "resume",
  reconcile: "reconcile",
  listen: "listen",
} as const;
export interface Owner {
  workspace: string;
  app: string;
  user: string;
  bot: string;
  channel: string;
}
export const rating = {
  resolved: "resolved",
  followup: "followup",
  incorrect: "incorrect",
} as const;
const labels = {
  [rating.resolved]: "Resolved",
  [rating.followup]: "Needs follow-up",
  [rating.incorrect]: "Incorrect",
};
type Rating = keyof typeof labels;
export const wire = {
  event: "event_callback",
  message: "message",
  dm: "im",
  section: "section",
  plain: "plain_text",
  buttons: "actions",
  button: "button",
  feedback: "block_actions",
} as const;
type Text = { type: typeof wire.plain; text: string };
export interface Post {
  channel: string;
  thread_ts: string;
  text: string;
  blocks: [
    { type: typeof wire.section; text: Text },
    {
      type: typeof wire.buttons;
      elements: { type: typeof wire.button; action_id: string; value: string; text: Text }[];
    },
  ];
}
export interface Transport {
  // null means Slack explicitly refused delivery. An exception means the outcome is unknown.
  post(reply: Post): Promise<string | null>;
}
const stamp = /^\d{1,16}\.\d{6}$/u;
const caseId = (id: number) => "DOG-" + String(id).padStart(3, "0");
const object = (x: unknown): Record<string, unknown> =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};

interface Case {
  id: number;
  root: string;
  goal: string | null;
  run_id: number | null;
  state: RunStatus;
  posted: string | null;
  attempted: number | null;
  created: number;
  checked: number;
  duplicates: number;
  held: number;
  feedback: Rating | null;
  delivered: number | null;
  interventions: number;
}
const terminal = new Set<RunStatus>([runStatus.completed, runStatus.failed, runStatus.cancelled]);
const paused = new Set<RunStatus>([
  runStatus.needsAttention,
  runStatus.blocked,
  runStatus.uncertain,
]);
export function numberOf(id: string) {
  const n = Number(id.slice(4));
  return Number.isSafeInteger(n) && n > 0 && id === caseId(n) ? n : 0;
}
function storedState(state: unknown) {
  const found = Object.values(runStatus).find((s) => s === state);
  if (!found) throw new Error("Invalid case state");
  return found;
}
function validate(row: Case) {
  storedState(row.state);
  if (row.feedback !== null && !Object.values(rating).includes(row.feedback))
    throw new Error("Invalid case rating");
  return row;
}
const labelFor = (c: Case) => caseId(c.id) + " · Run #" + c.run_id;

// The SDK already shortens file: URIs. Plain paths and Markdown targets can
// still contain local roots, including roots with URL-encoded spaces.
function slackPreview(config: Connection) {
  const roots = new Map<string, string>();
  function add(root: string, alias: string) {
    if (root.length < 2) return;
    roots.set(root, alias);
    roots.set(pathToFileURL(root).pathname, alias);
  }
  if (config.env["HOME"]) add(resolve(config.env["HOME"]), "~");
  for (const dir of [resolve(config.home), realpathSync(config.home)]) add(dir, "[pilot]");
  for (const dir of [resolve(config.cwd), realpathSync(config.cwd)]) add(dir, "[project]");
  const paths = [...roots].toSorted(([a], [b]) => b.length - a.length);
  return (result: string) => {
    const text = result
      .split(/(https?:\/\/[^\s<>()]+)/giu)
      .map((part, index) => {
        if (index % 2) return part;
        for (const [root, alias] of paths) {
          part = part.replaceAll(root, (match, offset: number) => {
            const tail = part.slice(offset + match.length);
            if (alias === "[project]" && tail.startsWith("/")) return ".";
            return /^(?:$|[/\s:`)\]'"#?!,;>]|\.(?:\s|$))/u.test(tail) ? alias : match;
          });
        }
        // Other local roots can appear in compiler output. Leave routes and relative links alone.
        return part.replace(
          /(?<![\w./~])(?:\/(?:Users|home|private|tmp|var|Volumes|mnt|root|opt|etc|usr)\/|[A-Za-z]:[\\/])[^\s<>")\]]+/gu,
          "[local path]",
        );
      })
      .join("");
    return text.length > 2900
      ? Array.from(text).slice(0, 1400).join("") + "… (see full run locally)"
      : text;
  };
}

export class CaseBook {
  constructor(protected readonly db: Database) {}
  static open(home: string, writable = false) {
    return new CaseBook(
      new Database(join(home, "pilot.db"), {
        readonly: !writable,
        readwrite: writable,
        create: false,
        strict: true,
      }),
    );
  }
  close() {
    this.db.close();
  }
  report(day = new Date().toISOString().slice(0, 10)) {
    const start = Date.parse(day + "T00:00:00Z");
    if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== day)
      throw new Error("Use YYYY-MM-DD (UTC).");
    const rows = this.db
      .query<Case, [number, number]>(
        "SELECT * FROM cases WHERE created>=? AND created<? ORDER BY id",
      )
      .all(start, start + 86400000)
      .map(validate);
    const count = (match: (row: Case) => boolean) => rows.filter(match).length;
    const times = rows.flatMap((row) =>
      row.delivered === null ? [] : [Math.max(0, row.delivered - row.created)],
    );
    return {
      day,
      total: rows.length,
      delivered: count((c) => c.posted !== null),
      unconfirmed: count((c) => c.attempted !== null && !c.posted),
      held: count((c) => !!c.held),
      failed: count((c) => c.state === runStatus.failed),
      cancelled: count((c) => c.state === runStatus.cancelled),
      unrated: count((c) => !!c.posted && !c.feedback),
      ratings: Object.fromEntries(
        Object.values(rating).map((r) => [r, count((c) => c.feedback === r)]),
      ),
      interventions: rows.reduce((n, c) => n + c.interventions, 0),
      redeliveries: rows.reduce((n, c) => n + c.duplicates, 0),
      meanDeliveryMs: times.length
        ? Math.round(times.reduce((a, b) => a + b, 0) / times.length)
        : null,
      cases: rows.map((c) => ({
        case: caseId(c.id),
        run: c.run_id,
        status: c.state,
        held: !!c.held,
        unconfirmed: c.attempted !== null && !c.posted,
        feedback: c.feedback,
      })),
    };
  }
  inspect(id: string) {
    const c = this.db.query<Case, [number]>("SELECT * FROM cases WHERE id=?").get(numberOf(id));
    if (!c) return null;
    validate(c);
    const observations = this.db
      .query<{ state: string; at: number; tasks: string }, [number]>(
        "SELECT at,state,tasks FROM observations WHERE case_id=? ORDER BY id",
      )
      .all(c.id)
      .map((row) => ({ ...row, state: storedState(row.state), tasks: JSON.parse(row.tasks) }));
    const { goal: _goal, ...metadata } = c;
    return { ...metadata, observations, tasks: observations.at(-1)?.tasks ?? [] };
  }
  resume(id: string) {
    return (
      this.db.run(
        "UPDATE cases SET held=0, interventions=interventions+1 WHERE id=? AND held=1 AND attempted IS NULL",
        [numberOf(id)],
      ).changes === 1
    );
  }
}

export class Lab extends CaseBook {
  private readonly team: ReturnType<typeof investigators>;
  private readonly preview: (result: string) => string;
  constructor(
    config: Connection,
    private readonly owner: Owner,
    private readonly transport: Transport,
  ) {
    mkdirSync(config.home, { recursive: true, mode: 0o700 });
    const file = join(config.home, "pilot.db");
    super(new Database(file, { create: true, strict: true }));
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=3000;
   PRAGMA secure_delete=ON;
   CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY, scope TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS cases (
     id INTEGER PRIMARY KEY, root TEXT UNIQUE NOT NULL, goal TEXT, run_id INTEGER UNIQUE,
     state TEXT NOT NULL, created INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0, posted TEXT,
     attempted INTEGER, delivered INTEGER, duplicates INTEGER NOT NULL DEFAULT 0,
     held INTEGER NOT NULL DEFAULT 0, interventions INTEGER NOT NULL DEFAULT 0,
     cli TEXT NOT NULL, sdk TEXT NOT NULL, feedback TEXT, rated INTEGER
   );
   CREATE TABLE IF NOT EXISTS observations (
     id INTEGER PRIMARY KEY, case_id INTEGER NOT NULL, at INTEGER NOT NULL,
     state TEXT NOT NULL, tasks TEXT NOT NULL
   );`);
    const scope = JSON.stringify([
      owner.workspace,
      owner.app,
      owner.user,
      owner.bot,
      owner.channel,
      realpathSync(config.cwd),
      config.runtime,
      config.hostId,
      config.model,
    ]);
    this.db.run("INSERT OR IGNORE INTO binding VALUES (1,?)", [scope]);
    if (!this.db.query("SELECT 1 FROM binding WHERE id=1 AND scope=?").get(scope)) {
      this.db.close();
      throw new Error("Pilot binding changed. Use the original settings or a new pilot home.");
    }
    this.team = investigators(config);
    this.preview = slackPreview(config);
  }
  accept(body: unknown) {
    const b = object(body),
      event = object(b["event"]),
      o = this.owner;
    const root = event["ts"],
      text = event["text"];
    if (
      b["type"] !== wire.event ||
      b["api_app_id"] !== o.app ||
      b["team_id"] !== o.workspace ||
      b["is_ext_shared_channel"] ||
      event["type"] !== wire.message ||
      event["channel_type"] !== wire.dm ||
      event["channel"] !== o.channel ||
      event["user"] !== o.user ||
      event["user"] === o.bot ||
      event["bot_id"] ||
      event["bot_profile"] ||
      event["subtype"] ||
      event["thread_ts"] ||
      event["hidden"] ||
      typeof root !== "string" ||
      !stamp.test(root) ||
      typeof text !== "string"
    )
      return null;
    const goal = /^investigate\s+([\s\S]+)$/iu.exec(text.trim())?.[1]?.trim();
    if (!goal || goal.length > 4000 || goal.includes("\0")) return null;
    this.db.run(
      `INSERT INTO cases(root,goal,state,created,cli,sdk) VALUES (?,?,?,?,?,?)
      ON CONFLICT(root) DO UPDATE SET duplicates=duplicates+1`,
      [
        root,
        goal,
        runStatus.queued,
        Date.now(),
        version.dependencies.gettomo,
        version.dependencies["@gettomo/sdk"],
      ],
    );
    return caseId(this.db.query<Case, [string]>("SELECT * FROM cases WHERE root=?").get(root)!.id);
  }
  private key(c: Case) {
    return ["slack", this.owner.workspace, this.owner.channel, c.root].join(":");
  }
  feedback(body: unknown) {
    const b = object(body),
      o = this.owner,
      msg = object(b["message"]),
      container = object(b["container"]);
    const actions = b["actions"];
    if (
      b["type"] !== wire.feedback ||
      b["api_app_id"] !== o.app ||
      object(b["team"])["id"] !== o.workspace ||
      object(b["user"])["id"] !== o.user ||
      object(b["channel"])["id"] !== o.channel ||
      container["channel_id"] !== o.channel ||
      msg["user"] !== o.bot ||
      msg["ts"] !== container["message_ts"] ||
      !Array.isArray(actions) ||
      actions.length !== 1
    )
      return false;
    const action = object(actions[0]),
      value = action["value"],
      ts = msg["ts"],
      root = msg["thread_ts"];
    const choice = Object.values(rating).find((r) => action["action_id"] === "dogfood." + r);
    if (
      !choice ||
      action["type"] !== wire.button ||
      typeof value !== "string" ||
      typeof ts !== "string" ||
      typeof root !== "string"
    )
      return false;
    return (
      this.db.run(
        "UPDATE cases SET feedback=?,rated=? WHERE id=? AND posted=? AND root=? AND feedback IS NULL",
        [choice, Date.now(), numberOf(value), ts, root],
      ).changes === 1
    );
  }
  async reconcile(id: string, lookup: (root: string, label: string) => Promise<string | null>) {
    const c = this.db
      .query<Case, [number]>(
        "SELECT * FROM cases WHERE id=? AND attempted IS NOT NULL AND posted IS NULL",
      )
      .get(numberOf(id));
    if (!c) return false;
    const ts = await lookup(c.root, labelFor(c));
    if (!ts || !stamp.test(ts)) return false;
    return (
      this.db.run(
        "UPDATE cases SET posted=?, delivered=?, interventions=interventions+1 WHERE id=? AND posted IS NULL",
        [ts, Math.floor(Number(ts) * 1000), c.id],
      ).changes === 1
    );
  }
  private verify(c: Case, run: Run) {
    if (
      run.team !== team.name ||
      run.idempotencyKey !== this.key(c) ||
      (c.run_id !== null && run.id !== c.run_id)
    )
      throw new Error("Run binding changed.");
  }
  private save(c: Case, run: Run) {
    this.verify(c, run);
    const tasks = JSON.stringify(
      run.tasks.map(({ id, agent, kind, status }) => ({ id, agent, kind, status })),
    );
    const now = Date.now();
    this.db
      .transaction(() => {
        this.db.run("UPDATE cases SET run_id=?, goal=NULL, state=?, checked=?,held=? WHERE id=?", [
          run.id,
          run.status,
          now,
          Number(paused.has(run.status)),
          c.id,
        ]);
        const last = this.db
          .query<{ tasks: string; state: string }, [number]>(
            "SELECT tasks,state FROM observations WHERE case_id=? ORDER BY id DESC LIMIT 1",
          )
          .get(c.id);
        if (last?.tasks !== tasks || last.state !== run.status)
          this.db.run("INSERT INTO observations(case_id,at,state,tasks) VALUES(?,?,?,?)", [
            c.id,
            now,
            run.status,
            tasks,
          ]);
      })
      .immediate();
  }
  async tick() {
    const c = this.db
      .query<Case, [string, string]>(
        "SELECT * FROM cases WHERE attempted IS NULL AND held=0 AND state NOT IN (?,?) ORDER BY checked,id LIMIT 1",
      )
      .get(runStatus.failed, runStatus.cancelled);
    if (!c) return;
    validate(c);
    let run: Run;
    try {
      if (c.run_id === null) {
        this.save(c, await this.team.start(c.goal!, this.key(c)));
        return;
      }
      const saved = await this.team.get(c.run_id);
      this.verify(c, saved);
      run = terminal.has(saved.status) ? saved : await this.team.resume(c.run_id);
      this.save(c, run);
    } catch (error) {
      this.db.run("UPDATE cases SET held=1 WHERE id=?", [c.id]);
      throw error;
    }
    if (run.status !== runStatus.completed) return;
    if (!run.result || !hasFinalAnswer(run)) {
      this.db.run("UPDATE cases SET held=1 WHERE id=?", [c.id]);
      return;
    }
    // A network error after acceptance is ambiguous. Only a readback may settle it.
    if (
      !this.db.run("UPDATE cases SET attempted=? WHERE id=? AND attempted IS NULL", [
        Date.now(),
        c.id,
      ]).changes
    )
      return;
    const label = labelFor(c);
    const reply = await this.transport.post({
      channel: this.owner.channel,
      thread_ts: c.root,
      text: label,
      blocks: [
        {
          type: wire.section,
          text: {
            type: wire.plain,
            text: label + "\n" + this.preview(run.result),
          },
        },
        {
          type: wire.buttons,
          elements: Object.values(rating).map((r) => ({
            type: wire.button,
            action_id: "dogfood." + r,
            value: caseId(c.id),
            text: { type: wire.plain, text: labels[r] },
          })),
        },
      ],
    });
    if (reply === null) {
      this.db.run("UPDATE cases SET attempted=NULL, held=1 WHERE id=? AND posted IS NULL", [c.id]);
      return;
    }
    if (!stamp.test(reply)) throw new Error("Unconfirmed Slack receipt.");
    this.db.run("UPDATE cases SET posted=?,delivered=? WHERE id=?", [reply, Date.now(), c.id]);
  }
}
