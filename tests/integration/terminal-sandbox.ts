import { testDir } from "../support/tmp.ts";
import { expect } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bin as cli } from "./cli-sandbox.ts";

// Run the real handoff worker across process boundaries. Only the terminal
// managers and model CLIs are fixtures. No credentials or sockets are needed.
export function setup(runtime: string) {
  // Detached workers can outlive the test. Leave their files for process teardown.
  const dir = testDir("friends ' terminal-");
  const home = join(dir, "home"),
    log = join(dir, "launches"),
    turns = join(dir, "turns");
  const env = {
    PATH: dir + ":" + process.env["PATH"],
    HOME: dir,
    GETTOMO_HOME: home,
    GETTOMO_RUNTIME: runtime,
    GETTOMO_HERDR_SESSION: "test",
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
  if(process.env.MOVE_FROM)(await import("node:fs")).renameSync(process.env.MOVE_FROM,process.env.MOVE_TO);
  if(process.env.WRONG_PROFILE){process.env.HOME="/wrong";process.env.CODEX_HOME="/wrong/.codex"}
  const launch=host==="rex"?args.slice(args.indexOf("--")+1):["/bin/sh","-c",host==="orca"?flag("--command"):args.at(-1)];
  const swap=process.env.REPLACE_DURING_CLAIM;let held;
  if(swap){held=new (await import("bun:sqlite")).Database(launch[5]);held.exec("BEGIN IMMEDIATE")}
  if(!process.env.UNCLAIMED)Bun.spawn(launch,{env:{...process.env},stdout:"ignore",stderr:"ignore",stdin:"ignore"}).unref();
  if(held){const fs=await import("node:fs");await Bun.sleep(800);fs.renameSync(swap,swap+".old");fs.cpSync(swap+".old",swap,{recursive:true});held.exec("COMMIT");held.close()}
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
  if(process.env.TEST_PROVIDER_CALLS)
    appendFileSync(process.env.TEST_PROVIDER_CALLS,JSON.stringify([${JSON.stringify(provider)},...args])+"\\n");
  if(args[0]==="debug"){console.log(JSON.stringify({models:[{slug:"test-model",visibility:"list",display_name:"Test"}]}));process.exit(0)}
  const prompt=await Bun.stdin.text();
  const resume=args.includes("resume")?flag("resume"):args.includes("--resume")?flag("--resume"):null;
  const sid=process.env.FIXED_ID??resume??(args.includes("--session-id")?flag("--session-id"):crypto.randomUUID());
  appendFileSync(process.env.TURNS,JSON.stringify({prompt,resume,sid,home:process.env.HOME,profile:process.env.CODEX_HOME,args,cwd:process.cwd(),gitDir:process.env.GIT_DIR??null})+"\\n");
  const marker=process.env.TEST_PROJECT_MARKER;
  const gate=process.env.TEST_PROJECT_GATE;
  if(gate){
    const {existsSync,writeFileSync}=await import("node:fs");
    writeFileSync(gate+".ready","");
    const deadline=performance.now()+45000;
    while(existsSync(gate)){
      if(performance.now()>=deadline)throw new Error("Timed out waiting for the project gate");
      await Bun.sleep(20);
    }
  }
  const write=/WRITE (\\S+)/.exec(prompt);if(write&&(args.includes("workspace-write")||args.includes("acceptEdits")))(await import("node:fs")).writeFileSync("a.txt",write[0]);
  if(resume && process.env.FIX_ON_REPAIR && args.includes("workspace-write"))
    (await import("node:fs")).writeFileSync("a.txt","WRITE fixed by repair");
  if(prompt.includes("SPAWN_WRITER")){
    Bun.spawn(["sh","-c","touch started; sleep 1; touch child-write"],{stdout:"ignore",stderr:"ignore"}).unref();
    while(!await Bun.file("started").exists()) await Bun.sleep(10);
  }
  if(prompt.includes("CANCEL_BUILDER")){
    const r=Bun.spawnSync([process.env.VB_BIN,"--url",process.env.TEST_URL,"tasks","cancel",process.env.TEST_TASK,"canceled"]);
    if(r.exitCode!==0)process.exit(4);
    await Bun.sleep(13500);
  }
  if(prompt.includes("HOLD"))await Bun.sleep(1600);
  if(prompt.includes("LATE_EDIT"))(await import("node:fs")).writeFileSync("late.txt","still running");
  const review=/Review candidate ([a-f0-9]{40,64})/.exec(prompt);
  const text=review?(process.env.BAD_VERDICT??(process.env.REJECT_REVIEW&&!prompt.includes("+WRITE fixed by repair")?"NEEDS_CHANGES "+review[1]+" fix the regression":"\\n\\n---\\n\\nPASS "+review[1])):prompt.includes("## Group @engineering")?"Plan\\n"+String.fromCharCode(96).repeat(3)+"friends-assignments\\n"+JSON.stringify({assignments:[{member:"max",instructions:"inspect login"}]})+"\\n"+String.fromCharCode(96).repeat(3):"verified result";
  const id=prompt.includes("DRIFT")?crypto.randomUUID():sid;
  const reply=marker?(await Bun.file(marker).text()).trim()+(resume?" follow-up":" initial"):text;
  if(${JSON.stringify(provider)}==="claude")console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,session_id:id,result:reply}));
  else for(const event of [{type:"thread.started",thread_id:id},{type:"turn.started"},{type:"item.completed",item:{type:"agent_message",text:reply}},{type:"turn.completed"}])console.log(JSON.stringify(event));
  if(process.env.EXTRA_TURN){console.log(JSON.stringify({type:"turn.started"}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"unconfirmed"}}))}
 `,
    );
  const run = (args: string[], extra: Record<string, string> = {}, cwd = dir) =>
    Bun.spawnSync([cli, ...args, "--json"], {
      env: { ...env, ...extra },
      cwd,
      timeout: 28000,
    });
  const ok = (args: string[], extra: Record<string, string> = {}, cwd = dir) => {
    const r = run(args, extra, cwd);
    expect(r.exitCode, r.stderr.toString() + r.stdout.toString()).toBe(0);
    return JSON.parse(r.stdout.toString());
  };
  const calls = () =>
    readFileSync(turns, "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
  return { ok, run, dir, home, log, calls, env };
}
