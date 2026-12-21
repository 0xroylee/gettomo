import { beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  unlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const cli = join(root, "apps/cli/dist/friends.js");
beforeAll(() => {
  expect(Bun.spawnSync(["bun", "run", "build"], { cwd: join(root, "apps/cli") }).exitCode).toBe(0);
});

// Run the real handoff worker across process boundaries. Only the terminal
// managers and model CLIs are fixtures. No credentials or sockets are needed.
function setup(runtime: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "friends ' terminal-")));
  const home = join(dir, "home"),
    log = join(dir, "launches"),
    turns = join(dir, "turns");
  const env = {
    PATH: dir + ":" + process.env["PATH"],
    HOME: dir,
    FRIENDS_HOME: home,
    FRIENDS_RUNTIME: runtime,
    FRIENDS_HERDR_SESSION: "test",
    LOG: log,
    TURNS: turns,
  };
  const executable = (name: string, src: string) => {
    const path = join(dir, name);
    writeFileSync(path, "#!" + process.execPath + "\n" + src);
    chmodSync(path, 0o700);
  };
  const prelude = `import {appendFileSync} from "node:fs";const args=process.argv.slice(2);const flag=k=>args[args.indexOf(k)+1];`;
  for (const host of ["orca", "herdr", "rex"])
    executable(
      host,
      prelude +
        `
  const host=${JSON.stringify(host)};
  appendFileSync(process.env.LOG,JSON.stringify([host,...args])+"\\n");
  if(host==="herdr"&&args.includes("workspace")){console.log(JSON.stringify({result:{root_pane:{pane_id:"w3:p7"}}}));process.exit(0)}
  if(host==="herdr" && (!args.includes("w3:p7")||flag("--session")!=="test"))process.exit(8);
  if(host==="orca" && (!flag("--worktree").startsWith("path:")||flag("--environment")!=="local"))process.exit(9);
  if(host==="rex" && !args.includes("--shell=none"))process.exit(7);
  if(process.env.REJECT)process.exit(1);
  if(process.env.WRONG_PROFILE){process.env.HOME="/wrong";process.env.CODEX_HOME="/wrong/.codex"}
  const launch=host==="rex"?args.slice(args.indexOf("--")+1):["/bin/sh","-c",host==="orca"?flag("--command"):args.at(-1)];
  Bun.spawn(launch,{env:{...process.env},stdout:"ignore",stderr:"ignore",stdin:"ignore"}).unref();
  if(process.env.REPEAT)Bun.spawn(launch,{stdout:"ignore",stderr:"ignore",stdin:"ignore"}).unref();
  console.log(JSON.stringify({ok:true,result:{terminal:{handle:"term_example"}},session_id:"session:test"}));
  if(process.env.LOST)process.exit(1);
 `,
    );
  for (const provider of ["codex", "claude"])
    executable(
      provider,
      prelude +
        `
  if(args[0]==="debug"){console.log(JSON.stringify({models:[{slug:"test-model",visibility:"list",display_name:"Test"}]}));process.exit(0)}
  const prompt=await Bun.stdin.text();
  const resume=args.includes("resume")?flag("resume"):args.includes("--resume")?flag("--resume"):null;
  const sid=process.env.FIXED_ID??resume??(args.includes("--session-id")?flag("--session-id"):crypto.randomUUID());
  appendFileSync(process.env.TURNS,JSON.stringify({prompt,resume,sid,home:process.env.HOME,profile:process.env.CODEX_HOME})+"\\n");
  if(prompt.includes("HOLD"))await Bun.sleep(1600);
  const text=prompt.includes("## Group @engineering")?"Plan\\n"+String.fromCharCode(96).repeat(3)+"friends-assignments\\n"+JSON.stringify({assignments:[{member:"max",instructions:"inspect login"}]})+"\\n"+String.fromCharCode(96).repeat(3):"verified result";
  const id=prompt.includes("DRIFT")?crypto.randomUUID():sid;
  if(${JSON.stringify(provider)}==="claude")console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,session_id:id,result:text}));
  else for(const event of [{type:"thread.started",thread_id:id},{type:"turn.started"},{type:"item.completed",item:{type:"agent_message",text}},{type:"turn.completed"}])console.log(JSON.stringify(event));
  if(process.env.EXTRA_TURN){console.log(JSON.stringify({type:"turn.started"}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"unconfirmed"}}))}
 `,
    );
  const run = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync([cli, ...args, "--json"], {
      env: { ...env, ...extra },
      cwd: dir,
      timeout: 28000,
    });
  const ok = (args: string[], extra: Record<string, string> = {}) => {
    const r = run(args, extra);
    expect(r.exitCode, r.stderr.toString() + r.stdout.toString()).toBe(0);
    return JSON.parse(r.stdout.toString());
  };
  const calls = () =>
    readFileSync(turns, "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
  return { ok, run, dir, home, log, calls };
}
for (const runtime of ["orca", "herdr", "rex"]) {
  test(runtime +
    " owns the model session across restart, duplicate worker launches and lost acknowledgements", () => {
    const s = setup(runtime);
    expect(s.ok(["models"]).find((p: any) => p.id === "codex").models[0].id).toBe("test-model");
    s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
    const ask = [
      "ask",
      "max",
      "private-login-redirect $(touch should-not-run)",
      "--request-id",
      "one",
    ];
    const first = s.ok(ask, { REPEAT: "1", LOST: "1" });
    expect(first.task.result).toBe("verified result");
    expect(s.ok(ask).task.id).toBe(first.task.id);
    expect(s.ok(["sessions", "--live"])[0]).toMatchObject({
      agentId: first.task.agentId,
      status: "idle",
    });
    expect(
      s.run(["resume", "1", "other", "--runtime", runtime === "rex" ? "orca" : "rex"]).exitCode,
    ).not.toBe(0);
    if (runtime === "herdr") {
      expect(
        s.run(["resume", "1", "wrong session"], { FRIENDS_HERDR_SESSION: "other" }).exitCode,
      ).toBe(5);
      expect(s.calls()).toHaveLength(1);
    }
    const again = s.ok(["resume", "1", "second"]);
    expect(again.task.agentId).toBe(first.task.agentId);
    expect(s.calls()).toHaveLength(2);
    expect(s.calls()[1].resume).toBe(s.calls()[0].sid);
    expect(readFileSync(s.log, "utf8")).not.toContain("private-login");
    expect(Bun.spawnSync(["test", "!", "-e", join(s.dir, "should-not-run")]).exitCode).toBe(0);
    expect(s.run(["resume", "2", "DRIFT"]).exitCode).not.toBe(0);
    expect(s.calls()).toHaveLength(3);
  }, 55000);
}
test("terminal group dispatch uses separate provider sessions, and a busy worker is never interrupted", () => {
  const s = setup("rex");
  s.ok(["create", "alex", "--model", "claude/sonnet", "--preset", "manager"]);
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  s.ok(["group", "create", "engineering", "--lead", "alex", "--members", "alex,max"]);
  const plan = s.ok(["ask", "@engineering", "inspect"]);
  expect(plan.assignments[0].child.task.result).toBe("verified result");
  expect(s.calls()[0].sid).not.toBe(s.calls()[1].sid);
  s.ok(["resume", "1", "HOLD", "--no-wait"]);
  expect(s.run(["resume", "1", "not now"]).exitCode).not.toBe(0);
  expect(s.ok(["resume", "3"]).task.result).toBe("verified result");
  expect(s.calls()[2].resume).toBe(s.calls()[0].sid);
  expect(s.calls()).toHaveLength(3);
}, 50000);
test("terminal failure before launch is retryable and unreadable state is preserved", () => {
  const s = setup("rex");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  const args = ["ask", "max", "test", "--request-id", "one"];
  expect(s.run(args, { REJECT: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(args).task.id).toBe(1);
  const path = join(s.home, "rex.db");
  const db = new Database(path);
  db.run("UPDATE turns SET session=?", [crypto.randomUUID()]);
  expect(s.run(["resume", "1", "do not send"]).exitCode).toBe(4);
  expect(s.ok(["tasks"])).toHaveLength(1);
  db.run("UPDATE turns SET state='damaged'");
  db.close();
  expect(s.run(["resume", "1", "do not send"]).exitCode).toBe(4);
  expect(s.calls()).toHaveLength(1);
  const read = new Database(path, { readonly: true });
  expect(read.query("SELECT state FROM turns").get()).toEqual({ state: "damaged" });
  read.close();
  unlinkSync(join(s.dir, "rex"));
}, 40000);

test("detached coordinator keeps an explicit runtime override without sending prompts", async () => {
  const s = setup("orca");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  s.ok(["ask", "max", "hello", "--runtime", "rex"]);
  try {
    s.ok(["daemon", "start", "--runtime", "rex", "--interval", "1"]);
    let status = s.ok(["daemon", "status"]);
    for (let i = 0; i < 40 && !status.lastScan; i++) {
      await Bun.sleep(150);
      status = s.ok(["daemon", "status"]);
    }
    expect(status).toMatchObject({ running: true, monitored: 1, active: 0, problem: null });
    expect(s.calls()).toHaveLength(1);
  } finally {
    s.run(["daemon", "stop"]);
  }
}, 25000);

const ready = () => {
  const s = setup("rex");
  s.ok(["create", "max", "--model", "codex/test-model", "--preset", "engineer"]);
  return s;
};
test("restore of a stale terminal database cannot redirect a later follow-up", () => {
  const s = ready();
  s.ok(["ask", "max", "start"]);
  s.ok(["resume", "1", "second"]);
  const db = new Database(join(s.home, "rex.db"));
  db.run("DELETE FROM turns WHERE seq=2");
  db.close();
  expect(s.run(["resume", "2", "never send"]).exitCode).toBe(4);
  expect(s.ok(["tasks"])).toHaveLength(2);
  expect(s.calls()).toHaveLength(2);
});
test("worker pins the caller's provider profile across terminal startup", () => {
  const s = ready();
  const profile = join(s.dir, "my config");
  s.ok(["ask", "max", "start"], { WRONG_PROFILE: "1", CODEX_HOME: profile });
  expect(s.calls()[0]).toMatchObject({ home: s.dir, profile });
});
test("a second agent cannot claim the same provider session", () => {
  const s = ready();
  const extra = { FIXED_ID: crypto.randomUUID() };
  s.ok(["ask", "max", "one"], extra);
  expect(s.run(["ask", "max", "two"], extra).exitCode).not.toBe(0);
  expect(s.ok(["task", "2"]).task.status).toBe("failed");
  expect(s.run(["resume", "2", "no"]).exitCode).not.toBe(0);
  expect(s.calls()).toHaveLength(2);
});
test("an existing truncated store stays empty and blocked", () => {
  const s = ready();
  const file = join(s.home, "rex.db");
  writeFileSync(file, "");
  expect(s.run(["models"]).exitCode).toBe(4);
  expect(readFileSync(file)).toHaveLength(0);
});
test("a partial second provider turn cannot replace a completed answer", () => {
  const s = ready();
  expect(s.run(["ask", "max", "first"], { EXTRA_TURN: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(["task", "1"]).task.result).toBeNull();
});
test("a rejected model before launch allows a corrected explicit retry", () => {
  const s = ready();
  const file = join(s.home, "friends/max/friend.yaml");
  const profile = readFileSync(file, "utf8");
  writeFileSync(file, profile.replace("codex/test-model", "other/test-model"));
  const ask = ["ask", "max", "one", "--request-id", "fix"];
  expect(s.run(ask).exitCode).not.toBe(0);
  expect(s.ok(["task", "1"]).receipt.status).toBe("failed");
  writeFileSync(file, profile);
  expect(s.ok(ask).task.id).toBe(1);
  expect(s.calls()).toHaveLength(1);
});

test("a late successful retry advances the session even when its task number is lower", () => {
  const s = ready();
  s.ok(["ask", "max", "one"]);
  const args = ["resume", "1", "retry A", "--request-id", "retry-a"];
  expect(s.run(args, { REJECT: "yes" }).exitCode).not.toBe(0);
  expect(s.ok(["resume", "1", "turn B"]).task.id).toBe(3);
  expect(s.ok(args).task.id).toBe(2);
  const path = join(s.home, "rex.db");
  const snapshot = readFileSync(path);
  const db = new Database(path);
  db.run("DELETE FROM turns WHERE seq=(SELECT MAX(seq) FROM turns)");
  db.close();
  expect(s.run(["resume", "2", "stale"]).exitCode).toBe(4);
  expect(s.calls()).toHaveLength(3);
  writeFileSync(path, snapshot);
  expect(s.ok(["resume", "2", "current"]).task.id).toBe(4);
  expect(s.calls()).toHaveLength(4);
}, 20000);
