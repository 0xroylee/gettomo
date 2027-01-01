import { removeTestDir } from "../support/tmp.ts";
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type FriendConfig,
  orcaWorkRemoved,
  retiredRuntime,
} from "../../packages/core/src/index.ts";
import GetTomo, {
  type AgentAvatar,
  avatar,
  runStatus,
  runtime,
  status,
} from "../../packages/sdk/src/index.ts";
import { assignmentPlan, bin, buildCli, sandbox } from "./cli-sandbox.ts";
import { buildArchives, installArchives } from "./release-fixture.ts";
import { goal, model, provider, scenario, team } from "./team-scenario.ts";

beforeAll(buildCli);
const dirs: string[] = [];
function fixture(data: Record<string, unknown> = scenario) {
  const sb = sandbox(data);
  dirs.push(sb.dir);
  const local = join(sb.dir, "node_modules", ".bin");
  mkdirSync(local, { recursive: true });
  symlinkSync(bin, join(local, "gettomo"));
  const options = { cwd: sb.dir, env: sb.env({}) };
  return { sb, options, tomo: new GetTomo(options) };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) removeTestDir(dir);
});

test("discovers the local CLI and lists only ready models", async () => {
  const { tomo } = fixture({
    providers: [provider, { ...provider, id: "disabled", enabled: false }],
  });
  expect(await tomo.models.list()).toMatchObject([{ id: model, isDefault: true }]);
});

test("direct retries keep their client scope and reject changed inputs without another send", async () => {
  const { sb, tomo, options } = fixture({});
  sb.setup();
  const idempotencyKey = "retry-42";
  const prompt = "Check login";
  const cliAsk = ["ask", "max", prompt, "--request-id", idempotencyKey];
  const cliId = sb.json(cliAsk).task.id;
  expect(sb.json(cliAsk).task.id).toBe(cliId);
  const max = await tomo.agents.retrieve("max");
  const turn = await max.ask(prompt, { idempotencyKey });
  expect(turn.id).not.toBe(cliId);
  const reopened = new GetTomo(options);
  const again = await reopened.agents.retrieve("max");
  expect((await again.ask(prompt, { idempotencyKey })).id).toBe(turn.id);
  await expect(again.ask("private changed input", { idempotencyKey })).rejects.toMatchObject({
    code: "conflict",
    exitCode: 5,
    rpcCode: -32005,
    idempotencyKey,
    message:
      "This key was used for different work. Retry with the original inputs or use a new key for new work.",
  });
  // A different teammate on a bound thread is a separate conflict, even with a fresh key.
  const alex = await reopened.agents.retrieve("alex");
  await expect(
    alex.ask(prompt, { threadId: idempotencyKey, idempotencyKey: "another-key" }),
  ).rejects.toMatchObject({ code: "conflict", message: expect.not.stringContaining("new key") });
  expect(sb.state().messages).toHaveLength(2);
});

test("CLI ownership guidance sends users back to public SDK history", async () => {
  const { sb, tomo, options } = fixture({});
  sb.setup();
  const max = await tomo.agents.retrieve("max");
  const turn = await max.ask("SDK-only prompt", { idempotencyKey: "sdk-only-key" });
  expect(turn.status).toBe(status.completed);

  const conflict = {
    code: "conflict",
    message:
      "Reopen the SDK client that started this thread and inspect it with tomo.agents.history(id) using the original SDK task ID.",
  } as const;
  for (const args of [
    ["resume", String(turn.id), "Continue"],
    ["link", "max", "--agent", turn.report.task.agentId],
    ["link", String(turn.id), "--agent", turn.report.task.agentId],
  ]) {
    expect(sb.run(args)).toEqual({
      status: 5,
      stdout: "",
      stderr: `gettomo: ${conflict.message}\n`,
    });
    expect(sb.json(args, 5)).toEqual({ error: conflict });
  }
  const reopened = new GetTomo(options);
  const history = await reopened.agents.history(turn.id);
  expect(history.turns.map((entry) => entry.taskId)).toEqual([turn.id]);
  expect(sb.state().messages).toHaveLength(1);
});

test("an implicit direct turn cannot inherit an occupied thread but exact retries still replay", async () => {
  const { sb, tomo, options } = fixture({});
  sb.setup();
  const max = await tomo.agents.retrieve("max");
  const threadId = "ticket-42";
  const first = await max.ask("first", { threadId, idempotencyKey: "event-1" });
  const again = await new GetTomo(options).agents.retrieve("max");
  await expect(again.ask("independent", { idempotencyKey: threadId })).rejects.toMatchObject({
    code: "conflict",
    idempotencyKey: threadId,
    message: expect.stringContaining("unused key"),
  });
  expect(sb.state().messages).toHaveLength(1);

  // An older SDK could have recorded this exact turn as a follow-up.
  const follow = await max.ask("independent", { threadId, idempotencyKey: threadId });
  expect(follow.report.task.parentId).toBe(first.id);
  expect((await again.ask("independent", { idempotencyKey: threadId })).id).toBe(follow.id);

  const root = await max.ask("new", { idempotencyKey: "another" });
  const next = await again.ask("continue", { threadId: "another", idempotencyKey: "next" });
  expect(next.report.task.parentId).toBe(root.id);
  expect((await again.ask("new", { idempotencyKey: "another" })).id).toBe(root.id);
  expect(sb.state().messages).toHaveLength(4);
});

test("a lost direct acknowledgement explains possible delivery and recovers with one send", async () => {
  const { sb, tomo, options } = fixture({});
  sb.setup();
  const max = await tomo.agents.retrieve("max");
  sb.setScenario({ faults: { start: "uncertain-after", inspect: "unavailable" } });
  const idempotencyKey = "lost-sdk";
  await expect(max.ask("private prompt", { idempotencyKey })).rejects.toMatchObject({
    code: "unavailable",
    rpcCode: -32007,
    idempotencyKey,
    message:
      "Delivery may have occurred. Retry with the same agent, prompt, thread and idempotency key.",
  });
  expect(sb.state().messages).toHaveLength(1);
  sb.setScenario({});
  const again = await new GetTomo(options).agents.retrieve("max");
  const recovered = await again.ask("private prompt", { idempotencyKey });
  expect(recovered.status).toBe(status.completed);
  expect((await again.ask("private prompt", { idempotencyKey })).id).toBe(recovered.id);
  expect(sb.state().messages).toHaveLength(1);
});

test("history hints keep out-of-scope and missing turns indistinguishable", async () => {
  const { sb, tomo } = fixture({});
  sb.setup();
  const cliId = sb.json(["ask", "max", "Check login"]).task.id;
  const max = await tomo.agents.retrieve("max");
  const turn = await max.ask("Check signup");
  expect((await tomo.history(cliId)).rootId).toBe(cliId);
  expect((await tomo.agents.history(turn.id)).rootId).toBe(turn.id);
  const missing = turn.id + 1;
  const expected = {
    code: "not-found",
    exitCode: 3,
    rpcCode: -32003,
    message:
      "History unavailable. Use tomo.history(id) for CLI tasks or tomo.agents.history(id) for direct SDK turns. Check the home, checkout, runtime and host.",
  };
  await expect(tomo.agents.history(cliId)).rejects.toMatchObject(expected);
  await expect(tomo.agents.history(missing)).rejects.toMatchObject(expected);
  await expect(tomo.history(missing)).rejects.toMatchObject(expected);
  expect(sb.state().messages).toHaveLength(2);
});

test("a team defined in code delivers one synthesized answer and persists in the CLI", async () => {
  const { tomo, sb } = fixture();
  const engineering = await tomo.teams.create(team);
  const run = await engineering.run(goal);
  expect(run.status).toBe(status.completed);
  expect(run.result).toBe("Ship after fixing the API tests.");
  expect(run.tasks.map((t) => t.agent).toSorted()).toEqual(["alex", "alex", "luna", "max"]);
  const { messages } = sb.state();
  expect(messages).toHaveLength(4);
  expect(messages[0]?.prompt).toContain(team.agents.luna);
  expect(messages[3]?.prompt).toContain("Route needs validation.");
  expect(messages[3]?.prompt).toContain("Test the error case.");
  expect(sb.run(["group", "show", team.name]).stdout).toContain("luna");
  expect((await tomo.runs.retrieve(run.id)).result).toBe(run.result);
});

test("an ambiguous or missing default needs a model, an existing agent keeps its choice", async () => {
  const { sb, tomo, options } = fixture({});
  const definition = { name: "max", role: team.agents.max };
  await expect(tomo.agents.create(definition)).rejects.toThrow("model");
  sb.setScenario({ providers: [] });
  await expect(tomo.agents.create(definition)).rejects.toThrow("model");
  sb.setScenario({});
  const max = await new GetTomo({ ...options, model }).agents.create(definition);
  expect(max.model).toBe(model);
  expect((await tomo.agents.create(definition)).model).toBe(model);
  const reply = await max.ask("Hello");
  expect(reply.result).toBe("Done: Hello");
  expect((await tomo.agents.retrieve("max")).name).toBe("max");
});

const editorFile = { role: "role", config: "config" } as const;
type EditorFile = (typeof editorFile)[keyof typeof editorFile];

test("a background editor receives the live config path", async () => {
  const { tomo, sb } = fixture();
  await tomo.agents.create({ name: "max", role: "Check test coverage." });
  const result = sb.run(["edit", "max", "--file", editorFile.config], {
    VISUAL: `sh -c 'echo "$1" > target' sh`,
  });
  expect(result.status).toBe(0);
  expect(readFileSync(join(sb.dir, "target"), "utf8").trim()).toBe(
    join(sb.home, "friends", "max", "friend.yaml"),
  );
});

async function whileEditing(
  sb: ReturnType<typeof sandbox>,
  file: EditorFile,
  onSave: string,
  write: () => Promise<void> | void,
) {
  const marker = join(sb.dir, "editing");
  const edit = Bun.spawn([bin, "edit", "max", "--file", file], {
    cwd: sb.dir,
    env: sb.env({
      EDITOR: `sh -c 'touch editing; for i in $(seq 100); do [ -f done ] && break; sleep 0.1; done; ${onSave}' sh`,
    }),
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    for (let i = 0; i < 100 && !(await Bun.file(marker).exists()); i++) await Bun.sleep(20);
    expect(await Bun.file(marker).exists()).toBe(true);
    await write();
  } finally {
    await Bun.write(join(sb.dir, "done"), "");
    await edit.exited;
  }
  return edit;
}

for (const file of Object.values(editorFile)) {
  test("an open " + file + " editor allows CLI writes without losing changes", async () => {
    const { tomo, sb } = fixture();
    await tomo.agents.create({ name: "max", role: "Check test coverage." });
    const onSave = file === editorFile.role ? 'echo UpdatedRole > "$1"' : "true";
    const edit = await whileEditing(sb, file, onSave, () => {
      expect(sb.run(["set", "max", "description", "Updated"]).status).toBe(0);
      if (file === editorFile.config) {
        const update = [
          "panel",
          "--json",
          "--update-friend",
          "max",
          "--model",
          model,
          "--",
          "Updated",
          "UpdatedRole",
        ];
        expect(sb.run(update).status).toBe(0);
      }
    });
    expect(edit.exitCode).toBe(0);
    expect((await tomo.agents.retrieve("max")).description).toBe("Updated");
    expect(readFileSync(join(sb.home, "friends", "max", "ROLE.md"), "utf8")).toBe("UpdatedRole\n");
  }, 15000);
}

test("a concurrent CLI editor cannot silently replace an SDK avatar update", async () => {
  const { tomo, sb } = fixture();
  const def = { name: "max", role: "Check test coverage." };
  await tomo.agents.create(def);
  const onSave = 'sed "s/^description:.*/description: Updated/" "$1" > edited && cat edited > "$1"';
  const edit = await whileEditing(sb, editorFile.config, onSave, async () => {
    await expect(tomo.agents.create({ ...def, avatar: ":rocket:" })).rejects.toMatchObject({
      code: "conflict",
    });
  });
  expect(edit.exitCode).toBe(0);
  expect((await tomo.agents.retrieve("max")).description).toBe("Updated");
  const updated = await tomo.agents.create({ ...def, description: "Updated", avatar: ":rocket:" });
  expect(updated.avatar).toBe(":rocket:");
}, 15000);

test("SDK avatar updates leave symlinked configs untouched", async () => {
  const { tomo, sb } = fixture();
  const def = { name: "max", role: "Check test coverage." };
  await tomo.agents.create(def);
  const config = join(sb.home, "friends", "max", "friend.yaml");
  const original = readFileSync(config);
  const target = join(sb.dir, "saved.yaml");
  writeFileSync(target, original, { mode: 0o600 });
  rmSync(config);
  symlinkSync(target, config);
  await expect(tomo.agents.create({ ...def, avatar: ":rocket:" })).rejects.toMatchObject({
    code: "blocked",
  });
  expect(lstatSync(config).isSymbolicLink()).toBe(true);
  expect(readFileSync(target)).toEqual(original);
});

test.skipIf(process.platform === "win32")(
  "SDK avatar updates leave non-private configs untouched",
  async () => {
    const { tomo, sb } = fixture();
    const def = { name: "max", role: "Check test coverage." };
    await tomo.agents.create(def);
    const config = join(sb.home, "friends", "max", "friend.yaml");
    const original = readFileSync(config);
    chmodSync(config, 0o644);
    await expect(tomo.agents.create({ ...def, avatar: ":rocket:" })).rejects.toMatchObject({
      code: "blocked",
    });
    expect(lstatSync(config).mode & 0o777).toBe(0o644);
    expect(readFileSync(config)).toEqual(original);
  },
);

test("SDK agent creation persists avatar overrides in the CLI roster", async () => {
  const { sb, tomo, options } = fixture();
  const definition = { name: "max", role: "Review API changes.", description: "API specialist" };
  const image: AgentAvatar = "https://cdn.example.com/max.png";
  const emoji: AgentAvatar = ":rocket:";
  const input = { ...definition, avatar: image };
  const show = () =>
    sb.json<{ friend: FriendConfig; role: string; memoryEntries: number }>([
      "show",
      definition.name,
    ]);
  const config = join(sb.home, "friends", definition.name, "friend.yaml");

  expect((await tomo.agents.create(input)).avatar).toBe(image);
  expect(show().friend.avatar).toBe(image);

  const reopened = new GetTomo(options);
  expect((await reopened.agents.retrieve(definition.name)).avatar).toBe(image);
  expect((await reopened.agents.create(definition)).avatar).toBe(image);
  expect(sb.run(["remember", definition.name, "Keep this note"]).status).toBe(0);
  const saved = show();
  const withEmoji = { ...definition, avatar: emoji };
  const retries = await Promise.all([
    reopened.agents.create(withEmoji),
    tomo.agents.create(withEmoji),
  ]);
  expect(retries.map((agent) => agent.avatar)).toEqual([emoji, emoji]);
  expect((await reopened.agents.create({ ...definition, avatar: undefined })).avatar).toBe(emoji);

  const beforeInvalid = readFileSync(config, "utf8");
  for (const invalid of [Symbol("bad"), () => ":rocket:"]) {
    await expect(
      tomo.agents.create({
        name: "nova",
        role: definition.role,
        avatar: invalid as unknown as AgentAvatar,
      }),
    ).rejects.toMatchObject({ code: "invalid" });
  }
  for (const invalid of [
    null,
    "http://cdn.example.com/max.png",
    "https://secret@cdn.example.com/max.png",
    ":bad emoji:",
    "winkfold:missing",
    `${avatar.winkfold.doodles}/not-real`,
  ]) {
    await expect(
      reopened.agents.create({ ...definition, avatar: invalid as AgentAvatar }),
    ).rejects.toMatchObject({
      code: "invalid",
      rpcCode: -32602,
    });
    expect(readFileSync(config, "utf8")).toBe(beforeInvalid);
  }
  await expect(
    tomo.agents.create({ name: "nova", role: definition.role, avatar: "https://invalid" }),
  ).rejects.toMatchObject({ code: "invalid" });
  expect((await tomo.agents.list()).map((agent) => agent.name)).toEqual([definition.name]);
  await expect(tomo.agents.create({ ...input, role: "Different role" })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(readFileSync(config, "utf8")).toBe(beforeInvalid);

  const reset = { ...definition, avatar: avatar.off };
  expect((await reopened.agents.create(reset)).avatar).toBeUndefined();
  const { avatar: _avatar, ...friend } = saved.friend;
  expect(show()).toMatchObject({ friend, role: saved.role, memoryEntries: saved.memoryEntries });
  expect(show().friend).not.toHaveProperty("avatar");
  expect(readFileSync(config, "utf8")).not.toMatch(/^avatar:/m);
  expect((await new GetTomo(options).agents.create(reset)).avatar).toBeUndefined();
  expect(sb.run(["memory", definition.name]).stdout).toContain("Keep this note");
});

test("SDK and CLI style assignments resolve collisions between pinned characters", async () => {
  const { tomo, sb } = fixture();
  const pinned = { role: "Review API changes.", avatar: "winkfold:doodles/winking" as const };
  const max = await tomo.agents.create({ ...pinned, name: "max" });
  await tomo.agents.create({ ...pinned, name: "nova" });
  const style = { ...pinned, name: "max", avatar: avatar.winkfold.doodles };
  const selected = await tomo.agents.create(style);
  expect(selected.avatar).toContain("avatar=doodles/");
  expect(selected.avatar).not.toEqual(max.avatar);
  expect((await tomo.agents.create(style)).avatar).toBe(selected.avatar);
  await tomo.agents.create({ ...pinned, name: "max" });
  expect(sb.run(["set", "max", "avatar", avatar.winkfold.doodles]).status).toBe(0);
  const current = await tomo.agents.retrieve("max");
  expect(current.avatar).toContain("avatar=doodles/");
  expect(current.avatar).not.toEqual(max.avatar);
});

test("SDK style retries preserve the chosen character after another agent resets", async () => {
  const { tomo } = fixture();
  const style = { name: "max", role: "Review API changes.", avatar: avatar.winkfold.bloom };
  const other = { ...style, name: "nova", avatar: "winkfold:bloom/peeking" as const };
  await tomo.agents.create(other);
  const selected = (await tomo.agents.create(style)).avatar;
  expect(selected).not.toContain("bloom/peeking");
  await tomo.agents.create({ ...other, avatar: avatar.off });
  expect((await tomo.agents.create(style)).avatar).toBe(selected);
  await tomo.agents.create({
    ...style,
    avatar: "https://winkfold.akoder.xyz/api/avatar?avatar=bloom/peeking&format=svg&size=16",
  });
  expect((await tomo.agents.create(style)).avatar).toBe(
    "https://winkfold.akoder.xyz/api/avatar?avatar=bloom/peeking&format=png&size=128",
  );
  const mixed = await tomo.agents.create({ ...style, avatar: avatar.winkfold.mixed });
  expect(mixed.avatar).toMatch(/avatar=(?:doodles|blocks|profiles)\//);
});

test("SDK Winkfold overrides use roster assignments and reset to the home style", async () => {
  const { sb, tomo, options } = fixture();
  const definition = { name: "max", role: "Review API changes." };
  const style = { ...definition, avatar: avatar.winkfold.bloom };
  const first = (await tomo.agents.create(style)).avatar;
  const second = (await tomo.agents.create({ ...style, name: "nova" })).avatar;
  const bloomUrl =
    /^https:\/\/winkfold\.akoder\.xyz\/api\/avatar\?avatar=bloom\/[a-z0-9-]+&format=png&size=128$/;
  expect(first).toMatch(bloomUrl);
  expect(second).toMatch(bloomUrl);
  expect(second).not.toBe(first);
  expect((await tomo.agents.create(style)).avatar).toBe(first);

  const pinned = await tomo.agents.create({
    ...definition,
    avatar: `${avatar.winkfold.doodles}/winking`,
  });
  expect(pinned.avatar).toBe(
    "https://winkfold.akoder.xyz/api/avatar?avatar=doodles/winking&format=png&size=128",
  );
  writeFileSync(
    join(sb.home, "config.yaml"),
    `runtime: ${runtime.rex}\navatarStyle: ${avatar.winkfold.bloom}\n`,
    { mode: 0o600 },
  );
  const reopened = new GetTomo(options);
  expect((await reopened.agents.retrieve(definition.name)).avatar).toBe(pinned.avatar);
  expect((await reopened.agents.create({ ...definition, avatar: avatar.off })).avatar).toMatch(
    bloomUrl,
  );
  expect(sb.json<{ friend: FriendConfig }>(["show", definition.name]).friend).not.toHaveProperty(
    "avatar",
  );
});

test("provisioning preflights all agents, supports concurrent retries and refuses conflicts", async () => {
  const { sb, tomo } = fixture();
  const invalid = {
    ...team,
    agents: { ...team.agents, luna: { role: "QA", model: "bad/unknown" } },
  };
  await expect(tomo.teams.create(invalid)).rejects.toMatchObject({ code: "invalid" });
  expect(await tomo.agents.list()).toHaveLength(0);
  await Promise.all([tomo.teams.create(team), tomo.teams.create(team)]);
  expect((await tomo.teams.list()).map((t) => t.name)).toEqual([team.name]);
  expect((await tomo.teams.retrieve(team.name)).lead).toBe(team.lead);
  expect(sb.run(["remember", "max", "Do not overwrite"]).status).toBe(0);
  expect(sb.run(["set", "max", "avatar", ":rocket:"]).status).toBe(0);
  await tomo.teams.create(team);
  for (const changed of [
    { ...team, lead: "luna" },
    { ...team, agents: { ...team.agents, max: "Changed" } },
    { ...team, agents: { ...team.agents, bob: "Review UI." } },
  ]) {
    await expect(tomo.teams.create(changed)).rejects.toMatchObject({ code: "conflict" });
  }
  expect(await tomo.agents.list()).toHaveLength(3);
  expect(sb.run(["memory", "max"]).stdout).toContain("Do not overwrite");
  expect((await tomo.agents.retrieve("max")).avatar).toBe(":rocket:");
});

test("run add reserves sdk: for exact replays without creating or changing queued work", async () => {
  const { sb, tomo } = fixture();
  await tomo.teams.create(team);
  const path = join(sb.home, "runs.db");
  const add = ["run", "add", "@" + team.name, "Review", "--request-id"];
  const reserved = [...add, "sdk:cli-178", "--limit", "4"];
  expect(sb.json(reserved, 2).error.message).toContain("sdk:");
  expect(await Bun.file(path).exists()).toBe(false);
  const { run } = sb.json([...add, "cli-178"]);
  expect(await tomo.runs.list()).toEqual([]);
  expect(sb.run(["run", "--help"]).stdout).toContain("sdk:");

  // Older CLIs could queue this ID. Preserve both its contents and its replay semantics.
  using queue = new Database(path);
  queue.run("UPDATE runs SET request_id=? WHERE id=?", ["sdk:cli-178", run.id]);
  const before = readFileSync(path);
  expect(sb.json(reserved)).toMatchObject({ _tag: "Existing", run: { id: run.id } });
  expect(sb.json([...add, "sdk:cli-178", "--limit", "3"], 5).error.message).toContain(
    "different settings",
  );
  expect(sb.json([...add, "sdk:new"], 2).error.message).toContain("sdk:");
  expect(await tomo.runs.list()).toMatchObject([{ id: run.id, idempotencyKey: "cli-178" }]);
  expect(readFileSync(path)).toEqual(before);
  expect(sb.state().messages).toHaveLength(0);
});

test("retired Orca runs refuse CLI and SDK replays without changing queued work", async () => {
  const { sb, tomo, options } = fixture();
  const engineering = await tomo.teams.create(team);
  const add = ["run", "add", "@" + team.name, "Review", "--request-id"];
  const { run } = sb.json([...add, "legacy"]);
  sb.json([...add, "ordinary"]);
  const path = join(sb.home, "runs.db");
  {
    using queue = new Database(path);
    queue.run("UPDATE runs SET runtime=?, host=?", [retiredRuntime.orca, "orca:legacy"]);
    queue.run("UPDATE runs SET request_id=? WHERE id=?", ["sdk:legacy", run.id]);
  }
  const before = readFileSync(path);
  const conflict = { code: "conflict", exitCode: 5, message: orcaWorkRemoved };
  for (const key of ["sdk:legacy", "ordinary"])
    expect(sb.json([...add, key], 5).error.message).toBe(orcaWorkRemoved);
  for (const prompt of ["Review", "Changed"])
    await expect(engineering.run(prompt, { idempotencyKey: "legacy" })).rejects.toMatchObject(
      conflict,
    );
  for (const call of [tomo.runs.retrieve, tomo.runs.resume, tomo.runs.cancel])
    await expect(call(run.id)).rejects.toMatchObject(conflict);
  const other = join(sb.dir, "away");
  mkdirSync(other);
  const away = new GetTomo({ ...options, cwd: other });
  const awayTeam = await away.teams.retrieve(team.name);
  await expect(awayTeam.run("Changed", { idempotencyKey: "legacy" })).rejects.toMatchObject({
    message: "Request conflicts with current state.",
  });
  await expect(away.runs.resume(run.id)).rejects.toMatchObject({
    message: "Session no longer visible in this workspace.",
  });
  expect(await tomo.runs.list()).toEqual([]);
  expect(sb.json(["run", "list"])).toHaveLength(2);
  expect(readFileSync(path)).toEqual(before);
  expect(sb.state().messages).toHaveLength(0);
});

test("team replay hints identify changed inputs only for a visible run", async () => {
  const { sb, tomo } = fixture();
  const engineering = await tomo.teams.create(team);
  const original = { idempotencyKey: "r42", limit: 2, wait: false };
  const run = await engineering.run("Private review", original);
  const conflict = {
    code: "conflict",
    rpcCode: -32005,
    exitCode: 5,
    idempotencyKey: original.idempotencyKey,
  };
  const mismatch = {
    ...conflict,
    message:
      "This key was used for different work. Retry with the original team, goal, limit and key.",
  };
  await expect(engineering.run("Private review", { ...original, limit: 3 })).rejects.toMatchObject(
    mismatch,
  );
  await expect(engineering.run("Other private goal", original)).rejects.toMatchObject(mismatch);
  sb.setScenario({
    ...scenario,
    sessions: [{ id: sb.state().messages[0]!.agent_id, cwd: join(sb.dir, "away") }],
  });
  await expect(engineering.run("Other private goal", original)).rejects.toMatchObject({
    ...conflict,
    message: "Request conflicts with current state.",
  });
  sb.setScenario(scenario);
  const file = join(sb.home, "groups", team.name + ".yaml");
  const roster = readFileSync(file, "utf8");
  writeFileSync(file, roster.replace("lead: alex", "lead: max"));
  await expect(engineering.run("Private review", original)).rejects.toMatchObject({
    ...conflict,
    message: "Request conflicts with current state.",
  });
  writeFileSync(file, roster);
  expect((await engineering.run("Private review", original)).id).toBe(run.id);
  expect(sb.state().messages).toHaveLength(1);
});

test("list recovers only SDK run summaries without advancing work", async () => {
  const { sb, tomo, options } = fixture();
  const engineering = await tomo.teams.create(team);
  expect(sb.run(["run", "add", "@" + team.name, "CLI only"]).status).toBe(0);
  expect(await tomo.runs.list()).toEqual([]);
  const completed = await engineering.run("Private request");
  const active = await engineering.run(goal, { wait: false, idempotencyKey: "pr42" });
  const before = sb.state().messages;
  const reopened = new GetTomo(options);
  const summaries = await reopened.runs.list();
  expect(summaries).toEqual([
    {
      id: completed.id,
      team: team.name,
      idempotencyKey: completed.idempotencyKey,
      status: status.completed,
    },
    { id: active.id, team: team.name, idempotencyKey: "pr42", status: status.running },
  ]);
  expect(sb.state().messages).toEqual(before);
  expect((await reopened.runs.retrieve(summaries[0]!.id)).result).toBe(completed.result);
  expect((await reopened.runs.resume(summaries[1]!.id)).status).toBe(status.completed);

  sb.setScenario({
    ...scenario,
    sessions: [{ id: before[0]!.agent_id, cwd: join(sb.dir, "away") }],
  });
  await expect(reopened.runs.retrieve(completed.id)).rejects.toMatchObject({ code: "conflict" });
  expect((await reopened.runs.list()).map((run) => run.id)).toEqual([active.id]);
});

test("list fails closed on inconsistent conversations and unreadable queue rows", async () => {
  const { sb, tomo } = fixture();
  const engineering = await tomo.teams.create(team);
  const first = await engineering.run("One");
  const second = await engineering.run("Two");
  using queue = new Database(join(sb.home, "runs.db"));
  queue.run("UPDATE runs SET lead_task=? WHERE id=?", [first.tasks[0]!.id, second.id]);
  await expect(tomo.runs.list()).rejects.toMatchObject({ code: "blocked" });
  queue.run("UPDATE runs SET runtime=? WHERE id=?", [runtime.paseo, second.id]);
  expect((await tomo.runs.list()).map((run) => run.id)).toEqual([first.id]);
  queue.run("UPDATE runs SET state='invalid' WHERE id=?", [second.id]);
  await expect(tomo.runs.list()).rejects.toMatchObject({ code: "blocked" });
  expect(sb.state().messages).toHaveLength(2);
});

test("reconnect, lookup and replay a paused final report without resending tasks", async () => {
  const { sb, tomo, options } = fixture({ ...scenario, faults: { awaitSynthesis: "permission" } });
  const engineering = await tomo.teams.create(team);
  const key = "pr42";
  const paused = await engineering.run(goal, { idempotencyKey: key });
  expect(paused).toMatchObject({ status: status.needsAttention, result: null });
  expect((await tomo.runs.retrieve(paused.id)).status).toBe(status.needsAttention);
  expect(await new GetTomo(options).runs.list()).toEqual([
    { id: paused.id, team: team.name, idempotencyKey: key, status: status.needsAttention },
  ]);
  const other = join(sb.dir, "other");
  mkdirSync(other);
  const away = new GetTomo({ ...options, cwd: other });
  expect(await away.runs.list()).toEqual([]);
  for (const call of [away.runs.retrieve, away.runs.resume, away.runs.cancel])
    await expect(call(paused.id)).rejects.toMatchObject({ code: "conflict" });
  sb.setScenario({ ...scenario, host: "another" });
  expect(await new GetTomo(options).runs.list()).toEqual([]);
  await expect(new GetTomo(options).runs.resume(paused.id)).rejects.toMatchObject({
    code: "conflict",
  });
  sb.setScenario(scenario);
  const finished = await new GetTomo(options).runs.resume(paused.id);
  expect(finished).toMatchObject({
    id: paused.id,
    status: status.completed,
    result: "Ship after fixing the API tests.",
  });
  expect((await engineering.run(goal, { idempotencyKey: key })).id).toBe(finished.id);
  await expect(engineering.run("Other goal", { idempotencyKey: key })).rejects.toMatchObject({
    code: "conflict",
  });
  expect(sb.state().messages).toHaveLength(4);
});

test("a CLI team can answer directly or start in the background and cancel before delegation", async () => {
  const { sb, tomo } = fixture({});
  sb.setup();
  const saved = await tomo.teams.retrieve(team.name);
  expect(await saved.run("Hello")).toMatchObject({
    status: status.completed,
    result: "Done: Hello",
  });
  sb.setScenario(scenario);
  const active = await saved.run(goal, { wait: false });
  expect(active).toMatchObject({ status: status.running, result: null });
  const stopped = await active.cancel();
  expect(stopped).toMatchObject({ status: runStatus.cancelled, result: null });
  expect((await stopped.resume()).status).toBe(runStatus.cancelled);
  expect(sb.state().messages).toHaveLength(2);
});

test("a pending leader returns a resumable run at the deadline", async () => {
  const { sb, tomo } = fixture({ ...scenario, faults: { await: "timeout" } });
  const saved = await tomo.teams.create(team);
  const pending = await saved.run(goal, { timeoutMs: 200 });
  expect(pending).toMatchObject({ status: status.running, result: null });
  sb.setScenario(scenario);
  expect((await pending.resume()).status).toBe(status.completed);
  expect(sb.state().messages).toHaveLength(4);
});

test("a failed prerequisite prevents dependent work and synthesis", async () => {
  const { sb, tomo } = fixture({
    ...scenario,
    rejectWorkers: ["max"],
    replies: [
      {
        match: goal,
        text: assignmentPlan([
          { member: "max", instructions: "Inspect routes" },
          { member: "luna", instructions: "Check findings", dependsOn: ["max"] },
        ]),
      },
    ],
  });
  const run = await (await tomo.teams.create(team)).run(goal);
  expect(run.status).toBe(runStatus.blocked);
  expect(run.result).toBeNull();
  expect(run.error).toContain("run show");
  expect(sb.state().messages).toHaveLength(1);
});

test("a lost start acknowledgement is reconciled without a second send", async () => {
  const { tomo, sb } = fixture({
    ...scenario,
    faults: { start: "uncertain-after", inspect: "unavailable" },
  });
  const saved = await tomo.teams.create(team);
  const pending = await saved.run(goal);
  expect(pending.status).toBe(status.uncertain);
  sb.setScenario({ ...scenario, awaitDelayMs: 700 });
  expect(await tomo.runs.list()).toMatchObject([{ id: pending.id, status: status.uncertain }]);
  expect((await pending.resume({ wait: false, timeoutMs: 3000 })).status).toBe(status.running);
  expect(sb.state().messages).toHaveLength(1);
  sb.setScenario(scenario);
  expect((await pending.resume()).status).toBe(status.completed);
  expect(sb.state().messages).toHaveLength(4);
});

test("a partially provisioned team can resume and respects individual models", async () => {
  const { tomo, options, sb } = fixture({});
  const other = "claude/claude-opus-5-5";
  const client = new GetTomo({ ...options, model });
  await client.agents.create({ name: "alex", role: team.agents.alex });
  await client.teams.create({
    ...team,
    agents: {
      ...team.agents,
      max: { role: team.agents.max, model: other, description: "API specialist" },
    },
  });
  expect((await tomo.agents.retrieve("max")).model).toBe(other);
  expect((await tomo.agents.retrieve("luna")).model).toBe(model);
  const saved = await tomo.teams.retrieve(team.name);
  await saved.run("Reply directly");
  expect(sb.state().messages[0]?.prompt).toContain("API specialist");
});

const check = (
  program: string,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
) => {
  const result = spawnSync(program, args, { cwd, env, encoding: "utf8", timeout: 20000 });
  if (result.status !== 0)
    throw new Error(`${program} ${args.join(" ")}: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
};

test("the installed README example runs unchanged in Node and Bun", () => {
  const root = join(import.meta.dir, "../..");
  buildArchives();
  for (const program of ["node", "bun"]) {
    const reviewScenario = {
      ...scenario,
      replies: [
        { match: "## Final report", text: "Ship after fixing the API tests." },
        {
          match: "## Group @engineering",
          text: assignmentPlan([{ member: "max", instructions: "Inspect API routes" }]),
        },
        {
          match: goal,
          text: assignmentPlan([
            { member: "api", instructions: "Inspect API routes" },
            { member: "qa", instructions: "Check test coverage" },
          ]),
        },
      ],
    };
    const sb = sandbox(reviewScenario);
    dirs.push(sb.dir);
    const run = (cmd: string, ...args: string[]) => check(cmd, args, sb.dir, sb.env({}));
    writeFileSync(join(sb.dir, "package.json"), JSON.stringify({ private: true, type: "module" }));
    installArchives(sb.dir, sb.env({}));
    const readme = join(sb.dir, "node_modules/@gettomo/sdk/README.md");
    const runExample = (path: string) => {
      const text = readFileSync(path, "utf8");
      const source = text.split("```ts\n")[1]?.split("```")[0]?.trim();
      if (!source) throw new Error(`Missing SDK quickstart in ${path}`);
      if (path === readme) expect(source.split("\n").length).toBeLessThanOrEqual(15);
      writeFileSync(join(sb.dir, "review.mjs"), source);
      return run(program, "review.mjs");
    };
    expect(runExample(readme)).toBe("Ship after fixing the API tests.");
    expect(sb.state().messages).toHaveLength(4);

    // A permission pause must identify the run to resume, even when it carries an error.
    sb.setScenario({});
    sb.setup();
    const faults = { awaitSynthesis: "permission" } as const;
    sb.setScenario({ ...reviewScenario, faults });
    const guides = [
      readme,
      join(root, "docs/sdk.md"),
      join(root, "README.md"),
      join(root, "README.zh-CN.md"),
    ];
    for (const [index, guide] of guides.entries()) {
      const output = runExample(guide);
      expect(output).toContain(`Run #${index + 2} (${runStatus.needsAttention})`);
      expect(output).toContain("Review pending permissions");
    }
  }
}, 60000);

test("concurrent retries share one run, even at the key length boundary", async () => {
  const { tomo, sb } = fixture();
  const saved = await tomo.teams.create(team);
  const idempotencyKey = "x".repeat(117);
  await expect(saved.run(goal, { idempotencyKey: idempotencyKey + "x" })).rejects.toThrow("117");
  const [a, b] = await Promise.all([
    saved.run(goal, { idempotencyKey }),
    saved.run(goal, { idempotencyKey }),
  ]);
  expect(a.id).toBe(b.id);
  expect(a.result).toBe("Ship after fixing the API tests.");
  expect(b.result).toBe(a.result);
  expect(sb.state().messages).toHaveLength(4);
});
test("failed synthesis has no final answer", async () => {
  const { tomo, sb } = fixture({ ...scenario, faults: { awaitSynthesis: "error" } });
  const saved = await tomo.teams.create(team);
  const run = await saved.run(goal);
  expect(run).toMatchObject({ status: status.failed, result: null });
  expect(sb.state().messages).toHaveLength(4);
});

test("corrupt profiles remain byte-identical and block provisioning", async () => {
  const { sb, tomo } = fixture();
  await tomo.agents.create({ name: "luna", role: team.agents.luna });
  const path = join(sb.home, "friends", "luna", "friend.yaml");
  const corrupted = "name: luna\nname: different\n";
  writeFileSync(path, corrupted);
  await expect(tomo.teams.create(team)).rejects.toMatchObject({ code: "blocked" });
  expect(readFileSync(path, "utf8")).toBe(corrupted);
  expect(await tomo.teams.list()).toHaveLength(0);
  expect(await tomo.agents.list()).toHaveLength(1);
});

test("cancelling a team with one busy slot preserves its dispatched task", async () => {
  const { tomo, sb } = fixture();
  const saved = await tomo.teams.create(team);
  const started = await saved.run(goal, { wait: false, limit: 1 });
  sb.setScenario({ ...scenario, faults: { awaitWorker: "permission" } });
  const active = await started.resume();
  expect(active.tasks.map((t) => t.agent)).toEqual(["alex", "max"]);
  expect(active.status).toBe(status.needsAttention);
  const cancelled = await active.cancel();
  expect(cancelled.status).toBe(runStatus.cancelled);
  expect(cancelled.tasks.map((t) => t.agent)).toEqual(["alex", "max"]);
  expect(sb.state().messages).toHaveLength(2);
});
