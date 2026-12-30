import { beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

const names = ["investigation", "diff-review", "verification"] as const;
const install = ["skill", "install"] as const;

test("skill install copies only the selected bundled document without runtime or setup", () => {
  const s = sandbox();
  const help = s.run(["skill", "--help"]).stdout;
  for (const name of names) {
    expect(help).toContain(name);
    const home = join(s.dir, "new", name);
    const args = [...install, name, "--home", home];
    const result = s.run([...args, "--json"], { GETTOMO_RUNTIME: "invalid" });
    const path = join(home, "skills", name, "SKILL.md");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ name, path, installed: true });
    expect(readdirSync(home)).toEqual(["skills"]);
    expect(readdirSync(join(home, "skills"))).toEqual([name]);
    expect(readFileSync(path)).toEqual(
      readFileSync(join(import.meta.dir, "../../skills", name, "SKILL.md")),
    );
    const before = lstatSync(path);
    expect(s.json(args).installed).toBe(false);
    expect(lstatSync(path).ino).toBe(before.ino);
    expect(lstatSync(path).mtimeMs).toBe(before.mtimeMs);
  }
  expect(existsSync(s.home)).toBe(false);
});

test("skill install rejects unknown names, additional selections and edits without overwriting", () => {
  const s = sandbox();
  for (const args of [[], ["gettomo"], ["../verification"], ["constructor"], names])
    expect(s.json([...install, ...args], 2).error.code).toBe("usage");
  expect(existsSync(s.home)).toBe(false);
  const args = [...install, names[2]];
  const { path } = s.json(args);
  writeFileSync(path, "PRIVATE");
  const result = s.run([...args, "--json"]);
  expect(result.status).toBe(5);
  expect(result.stdout + result.stderr).not.toContain("PRIVATE");
  expect(readFileSync(path, "utf8")).toBe("PRIVATE");
});

test("install leaves teammate access unchanged until the owner grants it", () => {
  const s = sandbox();
  s.setup();
  const config = join(s.home, "friends", "max", "friend.yaml");
  const before = readFileSync(config);
  const name = names[0];
  const { path } = s.json([...install, name]);
  expect(readFileSync(config)).toEqual(before);
  const ask = ["ask", "max", "--skill", name, "Investigate"];
  expect(s.run(ask).status).toBe(4);
  appendFileSync(config, `\nskills: [${name}]\n`);
  s.json(ask);
  expect(s.state().messages[0]!.prompt).toContain(
    readFileSync(path, "utf8").split("---\n")[2]!.trim(),
  );
});

test.skipIf(process.platform === "win32")(
  "skill install refuses unsafe directories and linked or public files",
  () => {
    const s = sandbox();
    const args = [...install, names[1]];
    const alias = join(s.dir, "alias");
    symlinkSync(s.dir, alias);
    expect(s.run([...args, "--home", join(alias, "nested", "home")]).status).toBe(4);
    expect(existsSync(join(s.dir, "nested"))).toBe(false);
    const { path } = s.json(args);
    const moved = join(s.dir, "outside");
    for (const entry of [s.home, join(s.home, "skills"), join(s.home, "skills", names[1]), path]) {
      const mode = entry === path ? 0o600 : 0o700;
      expect(lstatSync(entry).mode & 0o7777).toBe(mode);
      chmodSync(entry, mode | 0o044);
      expect(s.run(args).status).toBe(4);
      chmodSync(entry, mode);
      renameSync(entry, moved);
      symlinkSync(moved, entry);
      expect(s.run(args).status).toBe(4);
      unlinkSync(entry);
      renameSync(moved, entry);
    }
    linkSync(path, moved);
    expect(s.run(args).status).toBe(4);
  },
);
