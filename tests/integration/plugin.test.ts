import { beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { retiredRuntime } from "../../packages/core/src/index.ts";
import { runtime } from "../../packages/sdk/src/index.ts";
import { discordOptIn, experimental } from "../../apps/cli/src/experimental.ts";
import { demoPlugin } from "./plugin-fixture.ts";
import { scriptedCli } from "./scripted-cli.ts";
import { bin as cliBin, buildCli, sandbox } from "./cli-sandbox.ts";

beforeAll(buildCli);

test("plugin help distinguishes standalone Factory from paired chat plugins", () => {
  const { status, stdout } = sandbox().run(["plugin", "--help"]);
  expect(status).toBe(0);
  expect(stdout).toMatch(/Plugins:\s+vercel-factory\s+Standalone/i);
  expect(stdout).toContain("No chat account or plugin enable required");
  expect(stdout).toContain("gettomo plugin setup vercel-factory");
  expect(stdout).toContain(
    `gettomo plugin run vercel-factory --runtime ${runtime.paseo} --channel engineering --once`,
  );
  expect(stdout).toMatch(/team-manager\s+\/tomo today/);
  expect(stdout).toMatch(/github-review\s+\/tomo prs owner\/repo \(Slack only\)/);
  expect(stdout).toContain("For chat plugins, choose paired owner DMs on first enable");
  expect(stdout).toContain("Only install trusted code. Plugins run as you.");
});

test("plugin channel errors add the Discord opt-in only when disabled", () => {
  const s = sandbox();
  const name = "team-manager";
  s.json(["plugin", "install", name, "--from", demoPlugin(s.dir)]);
  const record = join(s.home, "plugins", name, "installed.json");
  const before = readFileSync(record);
  for (const [args, message] of [
    [[], "Choose paired owner DMs with --channels slack,discord."],
    [["--channels", "typo"], "Unknown channel. Choose slack or discord."],
  ] as const) {
    const enable = ["plugin", "enable", name, ...args];
    const off = s.json(enable, 2).error;
    expect(off.code).toBe("invalid");
    expect(off.message).toContain(discordOptIn);
    expect(readFileSync(record)).toEqual(before);
    const on = s.run([...enable, "--json"], { GETTOMO_EXPERIMENTAL: experimental.discord });
    expect(on.status).toBe(2);
    expect(JSON.parse(on.stdout).error).toEqual({ code: "invalid", message });
    expect(readFileSync(record)).toEqual(before);
  }
});

test("install pins a compatible package, requires configuration, and keeps data on uninstall", () => {
  const name = "team-manager";
  const s = sandbox();
  expect(s.json(["plugin", "list"])).toEqual([]);
  const folder = join(s.dir, "package");
  mkdirSync(folder);
  const manifest = (api: number, version = "0.2.0") =>
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({
        name: "@gettomo/plugin-team-manager",
        version,
        gettomoPlugin: { api, command: "today" },
      }),
    );
  writeFileSync(join(folder, "worker.js"), 'throw Error("must not start at install")');
  const install = ["plugin", "install", name, "--from", folder];
  manifest(2);
  expect(s.run(install).status).toBe(2);
  manifest(1, "0.1.0");
  expect(s.run(install).status).toBe(2);
  manifest(1, "0.2.1");
  expect(s.run(install).status).toBe(2);
  manifest(1);
  expect(s.json(install)).toMatchObject({ name, enabled: false, version: "0.2.0" });
  expect(s.run(["plugin", "list"]).stdout.trim()).toBe("team-manager 0.2.0 disabled");
  expect(s.run(["plugin", "enable", name]).status).toBe(2);
  expect(s.run(["plugin", "enable", name, "--channels", "slack"]).status).not.toBe(0);
  const data = join(s.home, "plugins", name, "data", "saved");
  writeFileSync(data, "keep");
  expect(s.json(["plugin", "disable", name])).toMatchObject({ enabled: false });
  expect(s.run(install).status).toBe(2);
  expect(s.run(["plugin", "uninstall", name]).status).toBe(0);
  expect(existsSync(data)).toBe(true);
  expect(s.json(["plugin", "list"])).toEqual([]);
  expect(s.run(["plugin", "install", "../unknown"]).status).toBe(2);
  expect(s.json(install)).toMatchObject({ version: "0.2.0" });
  expect(readFileSync(data, "utf8")).toBe("keep");
});

test("GitHub Review accepts both approved releases and requires uninstall before replacement", () => {
  const s = sandbox();
  const name = "github-review";
  const folder = join(s.dir, "package");
  mkdirSync(folder);
  const stage = (version: string) =>
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({
        name: "@gettomo/plugin-github-review",
        version,
        gettomoPlugin: { api: 1, command: "prs" },
      }),
    );
  writeFileSync(join(folder, "worker.js"), 'throw Error("must not start at install")');
  const install = ["plugin", "install", name, "--from", folder];
  stage("0.1.0");
  expect(s.json(install)).toMatchObject({ version: "0.1.0", enabled: false });
  stage("0.1.1");
  expect(s.run(install).stderr).toContain("Uninstall before replacing the package");
  expect(s.json(["plugin", "list"])).toEqual([
    { name, version: "0.1.0", enabled: false, channels: [] },
  ]);
  expect(s.json(["plugin", "disable", name])).toMatchObject({ version: "0.1.0", enabled: false });
  expect(s.run(["plugin", "uninstall", name]).status).toBe(0);
  for (const version of ["0.1.2", "0.1.1-rc.1", "0.1.1+build.1"]) {
    stage(version);
    expect(s.run(install).status).toBe(2);
  }
  stage("0.1.1");
  expect(s.json(install)).toMatchObject({ version: "0.1.1", enabled: false });
  expect(s.run(["plugin", "enable", name, "--channels", "slack"]).status).toBe(2);
  expect(s.json(["plugin", "list"])).toEqual([
    { name, version: "0.1.1", enabled: false, channels: [] },
  ]);
});

test("the bridge skips an outdated manager and starts other enabled plugins", async () => {
  const s = sandbox();
  const manager = "team-manager";
  const review = "github-review";
  for (const [name, command, version] of [
    [manager, "today", "0.2.0"],
    [review, "prs", "0.1.1"],
  ] as const) {
    const dir = join(s.dir, name);
    mkdirSync(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "@gettomo/plugin-" + name,
        version,
        gettomoPlugin: { api: 1, command },
      }),
    );
    writeFileSync(join(dir, "worker.js"), 'await Bun.write(import.meta.dir+"/started","yes");');
    s.json(["plugin", "install", name, "--from", dir]);
    const file = join(s.home, "plugins", name, "installed.json");
    const entry = JSON.parse(readFileSync(file, "utf8"));
    if (name === manager) entry.version = "0.1.0";
    writeFileSync(file, JSON.stringify({ ...entry, enabled: true }));
  }
  const started = (name: string) => existsSync(join(s.home, "plugins", name, "started"));
  const bridge = Bun.spawn([cliBin, "bridge", "run"], {
    cwd: s.dir,
    env: s.env({}),
    stderr: "pipe",
  });
  try {
    for (let i = 0; i < 100 && !started(review); i++) await Bun.sleep(50);
    expect(started(review)).toBe(true);
    expect(started(manager)).toBe(false);
    expect(s.json(["bridge", "status"]).running).toBe(true);
  } finally {
    bridge.kill();
    await bridge.exited;
  }
  expect(await new Response(bridge.stderr).text()).toContain("plugin uninstall team-manager");
  expect(s.json(["plugin", "list"])).toHaveLength(2);
  expect(s.json(["plugin", "disable", manager])).toMatchObject({ enabled: false });
  expect(s.run(["plugin", "enable", manager]).stderr).toContain("plugin uninstall team-manager");
  s.json(["plugin", "uninstall", manager]);
  expect(s.json(["plugin", "install", manager, "--from", join(s.dir, manager)])).toMatchObject({
    version: "0.2.0",
  });
}, 15000);

function registryInstall(name: string) {
  const s = sandbox();
  const installedCli = join(s.dir, "gettomo.js");
  copyFileSync(cliBin, installedCli);
  const pkg = "@gettomo/plugin-" + name;
  const folder = join(s.dir, "package");
  mkdirSync(folder);
  const stage = (version: string, plugin: object, code: string) => {
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({ name: pkg, version, gettomoPlugin: plugin }),
    );
    writeFileSync(join(folder, "worker.js"), code);
    expect(
      Bun.spawnSync(["tar", "-czf", version + ".tgz", "package"], { cwd: s.dir }).exitCode,
    ).toBe(0);
  };
  let latest = "";
  let releases: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, listener) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (path === "/" + pkg) {
        return Response.json({
          name: pkg,
          "dist-tags": { latest },
          versions: Object.fromEntries(
            releases.map((version) => [
              version,
              { name: pkg, version, dist: { tarball: new URL(version + ".tgz", listener.url) } },
            ]),
          ),
        });
      }
      if (releases.some((version) => path === `/${version}.tgz`))
        return new Response(Bun.file(join(s.dir, path.slice(1))));
      return new Response(null, { status: 404 });
    },
  });
  const install = async (tag: string, versions = [tag]) => {
    latest = tag;
    releases = versions;
    const child = Bun.spawn([installedCli, "plugin", "install", name, "--json"], {
      cwd: s.dir,
      env: s.env({
        npm_config_registry: server.url.href,
        npm_config_fetch_retries: "0",
        npm_config_prefer_online: "true",
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { status, stdout, stderr };
  };
  return { ...s, stage, install, stop: () => server.stop(true) };
}

test.each([
  { name: "team-manager", version: "0.1.0", plugin: { api: 1, command: "today" } },
  {
    name: "vercel-factory",
    version: "0.2.0",
    plugin: { api: 1, command: "factory", standalone: { min: 1, max: 1 } },
  },
])(
  "registry install refuses $name when only outdated workers exist",
  async ({ name, version, plugin }) => {
    const registry = registryInstall(name);
    try {
      registry.stage(version, plugin, 'throw Error("must not start at install")');
      expect((await registry.install(version)).status).not.toBe(0);
      expect(registry.json(["plugin", "list"])).toEqual([]);
    } finally {
      await registry.stop();
    }
  },
);

test.each(["0.1.0", "0.1.1"])("GitHub Review installs registry release %s", async (latest) => {
  const name = "github-review";
  const registry = registryInstall(name);
  const releases = latest === "0.1.1" ? ["0.1.0", "0.1.1", "0.1.2"] : ["0.1.0"];
  try {
    for (const version of releases)
      registry.stage(
        version,
        { api: 1, command: "prs" },
        'throw Error("must not start at install")',
      );
    const { status, stdout, stderr } = await registry.install(latest, releases);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(stdout)).toMatchObject({ name, version: latest, enabled: false });
  } finally {
    await registry.stop();
  }
});

test("Factory registry install rejects a downgrade and preserves the installed worker", async () => {
  const name = "vercel-factory";
  const registry = registryInstall(name);
  const root = join(registry.home, "plugins", name);
  const record = join(root, "installed.json");
  const saved = join(root, "data", "saved");
  const run = ["plugin", "run", name];
  try {
    for (const version of ["0.3.0", "0.3.1"]) {
      registry.stage(
        version,
        { api: 1, command: "factory", standalone: { min: 1, max: 1 } },
        `console.log(JSON.stringify({ message: "${version}" }));`,
      );
    }
    const initial = await registry.install("0.3.0");
    expect({ status: initial.status, stderr: initial.stderr }).toEqual({ status: 0, stderr: "" });
    expect(registry.json(run)).toEqual({ message: "0.3.0" });
    writeFileSync(saved, "preserve");
    const upgrade = await registry.install("0.3.1", ["0.3.0", "0.3.1"]);
    expect({ status: upgrade.status, stderr: upgrade.stderr }).toEqual({ status: 0, stderr: "" });
    expect(registry.json(run)).toEqual({ message: "0.3.1" });
    const worker = join(root, JSON.parse(readFileSync(record, "utf8")).digest + ".js");
    writeFileSync(worker, "changed");
    const reinstall = await registry.install("0.3.1", ["0.3.0", "0.3.1"]);
    expect({ status: reinstall.status, stderr: reinstall.stderr }).toEqual({
      status: 0,
      stderr: "",
    });
    expect(registry.json(run)).toEqual({ message: "0.3.1" });
    const currentRecord = readFileSync(record, "utf8");
    const currentWorker = readFileSync(worker, "utf8");
    const entries = readdirSync(root).toSorted();
    const { status, stdout, stderr } = await registry.install("0.3.0");
    expect(status).toBe(2);
    expect(JSON.parse(stdout).error.message).toContain("0.3.1 to 0.3.0");
    expect(stderr).toContain("0.3.1 to 0.3.0");
    expect(readFileSync(record, "utf8")).toBe(currentRecord);
    expect(readFileSync(worker, "utf8")).toBe(currentWorker);
    expect(readFileSync(saved, "utf8")).toBe("preserve");
    expect(readdirSync(root).toSorted()).toEqual(entries);
    expect(registry.json(run)).toEqual({ message: "0.3.1" });
  } finally {
    await registry.stop();
  }
}, 30000);

test("a missing global value cannot expose a private standalone option", () => {
  const s = sandbox();
  const secret = "demo-approval";
  for (const prefix of [[], ["--resume", "123", "--channel"]]) {
    const result = s.run([
      "plugin",
      "run",
      "vercel-factory",
      ...prefix,
      "--runtime",
      "--approve=" + secret,
      "--json",
    ]);
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(JSON.parse(result.stdout).error.message).toContain("--runtime needs a value");
    expect(result.stderr).toContain("--runtime needs a value");
  }
});

test("the installed factory runs once without chat pairing and refuses changed code", () => {
  const s = sandbox();
  const dir = join(s.dir, "factory");
  mkdirSync(dir);
  const factory = "vercel-factory";
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@gettomo/plugin-vercel-factory",
      version: "0.3.0",
      gettomoPlugin: { api: 1, command: "factory", standalone: { min: 1, max: 1, setup: true } },
    }),
  );
  const root = join(s.home, "plugins", factory);
  writeFileSync(
    join(dir, "worker.js"),
    'const input=await Bun.stdin.json();console.log(JSON.stringify({status:"idle",runtime:input.runtime,args:input.args}))',
  );
  s.json(["plugin", "install", factory, "--from", dir]);
  expect(s.run(["plugin", "list"]).stdout.trim()).toBe("vercel-factory 0.3.0 standalone");
  expect(s.json(["plugin", "list"])).toEqual([
    { name: factory, version: "0.3.0", enabled: false, channels: [] },
  ]);
  const args = [
    "plugin",
    "run",
    factory,
    "--runtime",
    runtime.paseo,
    "--channel",
    "engineering",
    "--once",
  ];
  expect(s.json(args)).toMatchObject({
    status: "idle",
    runtime: runtime.paseo,
    args: ["--channel", "engineering", "--once"],
  });
  expect(s.run(["plugin", "enable", factory, "--channels", "slack"]).status).not.toBe(0);
  const manifest = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  const install = ["plugin", "install", factory, "--from", dir];
  const saved = join(root, "data", "saved");
  writeFileSync(saved, "preserve");
  const file = join(root, "installed.json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  for (const version of ["0.1.0", "0.2.0"]) {
    writeFileSync(file, JSON.stringify({ ...record, version }));
    for (const verb of ["run", "setup"]) {
      expect(s.json(["plugin", verb, factory], 2).error.message).toContain(
        "plugin install " + factory,
      );
    }
    writeFileSync(manifest, JSON.stringify({ ...pkg, version }));
    expect(s.run(install).status).toBe(2);
    expect(s.json(["plugin", "list"])).toMatchObject([{ version }]);
  }
  writeFileSync(manifest, JSON.stringify(pkg));
  expect(s.json(install)).toMatchObject({ version: pkg.version });
  expect(readFileSync(saved, "utf8")).toBe("preserve");
  expect(
    s.json(
      args.map((arg) => (arg === runtime.paseo ? retiredRuntime.orca : arg)),
      2,
    ).error.message,
  ).toContain("Orca support was removed");
  writeFileSync(manifest, JSON.stringify({ ...pkg, version: "0.4.0" }));
  expect(s.run(install).status).toBe(2);
  expect(s.json(args)).toMatchObject({ status: "idle", runtime: runtime.paseo });
  writeFileSync(manifest, JSON.stringify(pkg));
  // Earlier previews used named fields on stdin and a fixed worker path.
  const legacy = join(root, "worker.js");
  renameSync(join(root, record.digest + ".js"), legacy);
  delete record.standaloneApi;
  writeFileSync(file, JSON.stringify(record));
  expect(s.run(args).stderr).toContain("plugin install " + factory);
  s.json(["plugin", "install", factory, "--from", dir]);
  expect(existsSync(legacy)).toBe(false);
  expect(s.run(args).status).toBe(0);
  writeFileSync(join(root, record.digest + ".js"), "console.log(1)");
  expect(s.run(args).status).not.toBe(0);
});

test("a second standalone worker owns new flags and updates without replacing saved data", async () => {
  // Supply a different official catalog at build time.
  const outdir = sandbox().dir;
  const bin = join(outdir, "gettomo.js");
  const name = "reporter";
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../apps/cli/src/main.ts")],
    target: "bun",
    outdir,
    naming: "gettomo.js",
    plugins: [
      {
        name: "reporter",
        setup(build) {
          build.onLoad({ filter: /official-plugins\.ts$/ }, () => ({
            loader: "ts",
            contents:
              'export const official = { reporter: { version: "~0.1.0", command: "reports", channels: [] } };',
          }));
        },
      },
    ],
  });
  expect(result.success).toBe(true);
  chmodSync(bin, 0o755);
  const s = scriptedCli(bin, {});
  const folder = join(s.dir, "package");
  mkdirSync(folder);
  const install = ["plugin", "install", name, "--from", folder];
  const run = ["plugin", "run", name, "--period=weekly"];
  const root = join(s.home, "plugins", name);
  const saved = join(root, "data", "saved");
  const pkg = "@gettomo/plugin-reporter";
  const stage = (version: string, source = pkg, min = 1, command = "reports") => {
    writeFileSync(
      join(folder, "package.json"),
      JSON.stringify({
        name: source,
        version,
        gettomoPlugin: { api: 1, command, standalone: { min, max: 2 } },
      }),
    );
    writeFileSync(
      join(folder, "worker.js"),
      `
      const { args } = await Bun.stdin.json();
      if (args.shift() !== "--period=weekly") process.exit(1);
      console.log(JSON.stringify({ message: "${version}", args }));
    `,
    );
  };
  stage("0.1.0");
  expect(s.json(install)).toMatchObject({ version: "0.1.0" });
  writeFileSync(saved, "keep");
  expect(s.run(run).stdout).toBe("0.1.0\n");
  expect(s.run([...run, "--help"]).stdout).toContain("plugin run");
  expect(s.run(["plugin", "enable", name]).status).toBe(2);
  stage("0.1.1");
  expect(s.json(install)).toMatchObject({ version: "0.1.1" });
  expect(JSON.parse(s.run([...run, "--json", "--", "--help"]).stdout).args).toEqual([
    "--",
    "--help",
  ]);
  for (const bad of [
    () => stage("0.1.2", "@gettomo/plugin-team-manager"),
    () => stage("0.2.0"),
    () => stage("0.1.2", pkg, 2),
    () => stage("0.1.2", pkg, 1, "other"),
  ]) {
    bad();
    expect(s.run(install).status).toBe(2);
    expect(s.json(run)).toEqual({ message: "0.1.1", args: [] });
  }
  expect(readdirSync(root).filter((x) => x.endsWith(".js"))).toHaveLength(1);
  expect(s.run(["plugin", "uninstall", name]).status).toBe(0);
  expect(readdirSync(root)).toEqual(["data"]);
  expect(readFileSync(saved, "utf8")).toBe("keep");
}, 30000);
