import { randomBytes } from "node:crypto";
import { FriendsError } from "@gettomo/core";
import { readHomeConfigSync } from "@gettomo/storage";
import { resolveRuntime, resolvePaseoUrl } from "./onboarding/setup.ts";
import type { Parsed } from "./args.ts";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { PluginBridge, PluginDestination } from "@gettomo/channels";
import { writePrivateFileAtomic } from "@gettomo/platform";
import {
  installed,
  summary,
  pluginNames,
  pluginDir,
  workerPath,
  protocol,
  type Installation,
} from "./plugins.ts";
import type { CliIo } from "./cli-context.ts";

const kind = {
  init: "init",
  ready: "ready",
  message: "message",
  home: "home",
  post: "post",
  receipt: "receipt",
  ping: "ping",
  pong: "pong",
  online: "online",
  coverage: "coverage",
  checkBinding: "checkBinding",
} as const;
type Network = PluginDestination["network"];
type Button = { label: string; token: string; value?: string; primary?: boolean };
type Route = { context: string; buttons: Button[] };
type Card = Parameters<PluginDestination["send"]>[0];
const issue = (label: string): Button => ({
  label,
  token: "fp:" + randomBytes(12).toString("hex"),
});
function field(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    throw Error("Invalid plugin card");
  return value;
}
// Workers supply content and private action values. Only the bridge issues wire tokens.
function layout(input: unknown, buttons: Button[]): Card["layout"] {
  if (input === undefined) return;
  const { title, sections, markdown, inline } = input as Record<string, unknown>;
  if (!Array.isArray(sections) || !sections.length || sections.length > 12)
    throw Error("Invalid sections");
  return {
    ...(markdown === true ? { markdown: true } : {}),
    ...(inline === true && markdown === true ? {} : { title: field(title, 120) }),
    sections: sections.map((row: Record<string, unknown>) => {
      const { text, note, actions = [] } = row;
      if (!Array.isArray(actions) || actions.length > 5 || (!text && !note && !actions.length))
        throw Error("Invalid card row");
      return {
        ...(text === undefined ? {} : { text: field(text, 2000) }),
        ...(note === undefined ? {} : { note: field(note, 500) }),
        actions: actions.map((item: Record<string, unknown>) => {
          const button = { ...issue(field(item["label"], 60)), primary: item["primary"] === true };
          buttons.push({ ...button, value: field(item["value"], 1024) });
          return button;
        }),
      };
    }),
  };
}
const environment = (io: CliIo) => {
  const env: Record<string, string> = {};
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
    "REX_SERVER",
    "GETTOMO_RUNTIME",
    "GETTOMO_SCRIPTED_SCENARIO",
    "GETTOMO_PASEO_URL",
    "GETTOMO_HERDR_SESSION",
    "GETTOMO_REX_BIN",
    "GETTOMO_HERDR_BIN",
  ]) {
    const value = io.env[key];
    if (value) env[key] = value;
  }
  return env;
};
function start(
  entry: Installation,
  home: string,
  io: CliIo,
  parsed: Parsed,
  ports: Map<Network, PluginDestination>,
  failed: () => void,
) {
  const dir = pluginDir(home, entry.name);
  const file = join(dir, "routes.json");
  const routes = new Map<string, Route>(
    existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [],
  );
  let homeView: { id: string; route: Route } | undefined;
  const key = (to: PluginDestination, stamp: string) =>
    [entry.generation, to.network, to.pairing, stamp].join("/");
  const config = readHomeConfigSync(home);
  const env = environment(io);
  if (config?.herdrSession && !env["GETTOMO_HERDR_SESSION"])
    env["GETTOMO_HERDR_SESSION"] = config.herdrSession;
  const worker = new Worker(workerPath(dir, entry), { env, smol: true });
  let closed = false;
  let ready = false;
  let missed = 0;
  const queue: Array<() => void> = [];
  const send = (data: object) => worker.postMessage({ api: protocol, ...data }, []);
  const valid = () => {
    if (closed) return false;
    try {
      return installed(home, entry.name)?.generation === entry.generation;
    } catch {
      return false;
    }
  };
  const bound = (to: PluginDestination) =>
    ports.get(to.network) === to && to.valid() && entry.bindings[to.network] === to.pairing;
  function stop() {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    worker.terminate();
  }
  function fail() {
    if (closed) return;
    stop();
    failed();
  }
  const watch = setInterval(() => {
    if (++missed > 3) return fail();
    if (ready) send({ kind: kind.ping });
  }, 5000);
  function online() {
    if (ready && !closed)
      send({
        kind: kind.online,
        channels: [...ports.values()].filter(bound).map((p) => p.network),
      });
  }
  async function handle(m: Record<string, unknown>) {
    if (!m || m["api"] !== protocol) return;
    // A scan can outlive its installation. Check the active generation and
    // destination before each new read, independently of the periodic sync.
    if (ready && m["kind"] === kind.checkBinding && typeof m["id"] === "string") {
      const to = ports.get(m["network"] as Network);
      const current = valid() && to && bound(to);
      send({ kind: kind.receipt, id: m["id"], outcome: current ? "sent" : "offline" });
      return;
    }
    if (!valid()) return;
    if (m["kind"] === kind.pong) {
      missed = 0;
      return;
    }
    if (!ready && m["kind"] === kind.ready) {
      ready = true;
      online();
      for (const flush of queue) flush();
      queue.length = 0;
      return;
    }
    if (!ready) return;
    if (m["kind"] === kind.coverage) {
      const { id, host, agent, task, requests, network } = m;
      if (
        typeof id !== "string" ||
        typeof host !== "string" ||
        typeof agent !== "string" ||
        typeof task !== "number" ||
        !Number.isSafeInteger(task) ||
        !Array.isArray(requests) ||
        requests.length > 128 ||
        !requests.every((r) => typeof r === "string")
      )
        return;
      const port = ports.get(network as Network);
      const covered =
        port && bound(port) && port.coverage
          ? await port.coverage(host, agent, task, requests).catch(() => [])
          : [];
      if (valid()) send({ kind: kind.coverage, id, requests: port && bound(port) ? covered : [] });
      return;
    }
    if (m["kind"] !== kind.post) return;
    const { id, network, text, context } = m;
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 1900 ||
      typeof id !== "string" ||
      typeof context !== "string" ||
      context.length > 128
    )
      return fail();
    const to = ports.get(network as Network);
    let outcome = "offline";
    if (to && bound(to)) {
      outcome = "uncertain";
      const current = () => valid() && bound(to);
      const labels = m["buttons"] ?? [];
      if (
        !Array.isArray(labels) ||
        labels.length > 3 ||
        labels.some((l) => typeof l !== "string" || !l.trim() || l.length > 40)
      )
        return fail();
      const buttons = labels.map((l: string) => issue(l));
      const ui = layout(m["layout"], buttons);
      const card: Card = {
        text,
        rows: ui || !buttons.length ? [] : [buttons],
        ...(ui ? { layout: ui } : {}),
      };
      const isHome = m["home"] === true;
      const replace = m["replace"];
      if (
        replace !== undefined &&
        (typeof replace !== "string" || isHome || !routes.has(key(to, replace)))
      )
        return fail();
      const stamp = isHome
        ? await to.publishHome?.(card, current).catch(() => undefined)
        : await to.send(card, current, replace).catch(() => undefined);
      if (stamp === null) outcome = "offline";
      if (stamp && current()) {
        if (isHome) homeView = { id: stamp, route: { context, buttons } };
        else {
          routes.set(key(to, stamp), { context, buttons });
          if (routes.size > 256) routes.delete(routes.keys().next().value!);
          writePrivateFileAtomic(file, JSON.stringify([...routes].slice(-256)));
        }
        outcome = "sent";
      }
    }
    if (valid()) send({ kind: kind.receipt, id, outcome });
  }
  worker.addEventListener("message", (e) => {
    void handle(e.data).catch(fail);
  });
  worker.addEventListener("error", (e) => {
    e.preventDefault();
    fail();
  });
  worker.addEventListener("close", fail);
  send({
    kind: kind.init,
    checkBinding: true,
    activationFile: join(dir, "installed.json"),
    layouts: true,
    runtime: resolveRuntime(parsed, io, config),
    paseoUrl: resolvePaseoUrl(parsed, io, config),
    dataDir: join(dir, "data"),
    home,
    entry: io.entry,
    cwd: io.cwd,
    channels: summary(entry).channels,
  });
  function dispatch(to: PluginDestination, event: object) {
    const post = () => {
      if (bound(to) && valid()) send({ network: to.network, ...event });
    };
    if (ready) post();
    else if (queue.length < 32) queue.push(post);
  }
  const openHome: NonNullable<PluginBridge["home"]> = (to, view, token) => {
    if (!bound(to) || !valid() || !to.publishHome) return;
    if (!view) return dispatch(to, { kind: kind.home });
    if (homeView?.id !== view) return;
    const route = homeView.route;
    const index = route.buttons.findIndex((b) => b.token === token && b.value !== undefined);
    if (index < 0) return;
    const button = route.buttons.splice(index, 1)[0]!;
    dispatch(to, { kind: kind.home, action: button.value, context: route.context });
  };
  const accept: PluginBridge["accept"] = (to, input, root) => {
    if (!bound(to) || !valid()) return;
    const route = root ? routes.get(key(to, root)) : undefined;
    const context = route?.context;
    let action: string | undefined;
    if (input.startsWith("fp:")) {
      const button = route?.buttons.find((b) => b.token === input);
      if (!button) return;
      input = button.label;
      action = button.value;
    }
    const match = /^\/tomo\s+([\w-]+)(?:\s+([\s\S]*))?$/i.exec(input.trim());
    if (root ? !context : match?.[1]?.toLowerCase() !== entry.command) return;
    return (id) => {
      if (root && routes.get(key(to, root)) !== route) return;
      dispatch(to, {
        kind: kind.message,
        id,
        text: root ? input : (match?.[2] ?? ""),
        context,
        ...(action ? { action, replace: root } : {}),
      });
    };
  };
  return { stop, online, accept, openHome, generation: entry.generation };
}
export function pluginHost(
  home: string,
  io: CliIo,
  parsed: Parsed,
): PluginBridge & { stop: () => void } {
  const ports = new Map<Network, PluginDestination>();
  const active = new Map<string, ReturnType<typeof start>>();
  const failures = new Map<string, string>();
  const sync = () => {
    for (const name of pluginNames) {
      const previous = active.get(name);
      try {
        const entry = installed(home, name);
        if (previous && entry?.generation === previous.generation) continue;
        previous?.stop();
        active.delete(name);
        if (!entry?.enabled || entry.generation === failures.get(name)) continue;
        const fail = (error?: unknown) => {
          active.delete(name);
          failures.set(name, entry.generation);
          io.writeError?.(
            error instanceof FriendsError
              ? error.message + "\n"
              : "Plugin " + name + " stopped. Check the installation and enable it again.\n",
          );
        };
        try {
          active.set(name, start(entry, home, io, parsed, ports, fail));
        } catch (error) {
          fail(error);
        }
      } catch {
        previous?.stop();
        active.delete(name);
      }
    }
  };
  sync();
  const timer = setInterval(sync, 1000);
  const online = () => {
    for (const instance of active.values()) instance.online();
  };
  return {
    attach(to) {
      ports.set(to.network, to);
      online();
      return () => {
        if (ports.get(to.network) === to) {
          ports.delete(to.network);
          online();
        }
      };
    },
    home(to, view, token) {
      for (const instance of active.values()) instance.openHome(to, view, token);
    },
    accept(to, text, root) {
      for (const instance of active.values()) {
        const route = instance.accept(to, text, root);
        if (route) return route;
      }
      return;
    },
    stop() {
      clearInterval(timer);
      for (const instance of active.values()) instance.stop();
      active.clear();
      ports.clear();
    },
  };
}
