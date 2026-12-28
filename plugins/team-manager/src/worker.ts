import type { Presentation } from "./briefing.ts";
import { manager } from "./manager.ts";
import { service, type Network, type Setup, type Receipt, type Work } from "./work.ts";

const api = 1;
const kind = {
  ping: "ping",
  pong: "pong",
  init: "init",
  online: "online",
  message: "message",
  home: "home",
  ready: "ready",
  receipt: "receipt",
  post: "post",
  coverage: "coverage",
} as const;
type EventData =
  | ({ kind: "init" } & Setup)
  | { kind: "ping" }
  | { kind: "receipt"; id: string; outcome: Receipt }
  | { kind: "coverage"; id: string; requests: string[] }
  | { kind: "online"; channels: Network[] }
  | { kind: "home"; network: Network; action?: string; context?: string }
  | {
      kind: "message";
      network: Network;
      text: string;
      context?: string;
      action?: string;
      replace?: string;
    };
declare const self: Worker;
let instance: ReturnType<typeof manager>;
let online: Network[] = [];
let tail = Promise.resolve();
// Report requests can arrive while the morning scan owns the serialized queue.
// Give feedback off the queue, and reuse the scheduled delivery if it succeeds.
const waiting = new Map<Network, ReturnType<typeof setTimeout>>();
const receipts = new Map<string, (value: Receipt) => void>();
const checks = new Map<string, (items: string[]) => void>();
async function coverage(work: Work): Promise<string[]> {
  if (!work.task || !work.requestIds?.length || work.requestIds.length > 128) return [];
  return new Promise((resolve) => {
    const id = crypto.randomUUID();
    const finish = (items: string[]) => {
      clearTimeout(timer);
      checks.delete(id);
      resolve(items);
    };
    const timer = setTimeout(() => finish([]), 5000);
    checks.set(id, finish);
    self.postMessage(
      {
        api,
        kind: kind.coverage,
        id,
        network: service.slack,
        host: work.host,
        agent: work.id,
        task: work.task,
        requests: work.requestIds,
      },
      [],
    );
  });
}
function post(
  network: Network,
  text: string,
  context: string,
  buttons?: string[],
  presentation?: Presentation,
) {
  return new Promise<Receipt>((resolve) => {
    const id = crypto.randomUUID();
    const finish = (outcome: Receipt) => {
      if (
        context !== "alert" &&
        (buttons || (presentation && !presentation.home && !presentation.replace)) &&
        outcome === "sent"
      ) {
        clearTimeout(waiting.get(network));
        waiting.delete(network);
      }
      receipts.delete(id);
      clearTimeout(timeout);
      resolve(outcome);
    };
    const timeout = setTimeout(() => finish("uncertain"), 15000);
    receipts.set(id, finish);
    self.postMessage(
      { api, kind: kind.post, id, network, text, context, buttons, ...presentation },
      [],
    );
  });
}
function enqueue(operation: () => Promise<unknown>, network?: Network) {
  tail = tail
    .then(operation)
    .then(() => undefined)
    .catch(async () => {
      if (network)
        await post(
          network,
          "Team Manager could not complete the request. Check sources and team runs.",
          "error",
        );
      else console.error("Team Manager scan unavailable.");
    });
}
let scanning = false;
let changed = false;
function scan() {
  if (scanning || online.length === 0) return;
  scanning = true;
  enqueue(() =>
    instance.tick(online).finally(() => {
      scanning = false;
      if (changed) {
        changed = false;
        scan();
      }
    }),
  );
}
self.addEventListener("message", (event: MessageEvent<EventData & { api: number }>) => {
  const m = event.data;
  if (m.api !== api) return;
  switch (m.kind) {
    case kind.ping:
      self.postMessage({ api, kind: kind.pong }, []);
      break;
    case kind.receipt:
      receipts.get(m.id)?.(m.outcome);
      break;
    case kind.coverage:
      checks.get(m.id)?.(m.requests);
      break;
    case kind.init:
      instance = manager(m, post, coverage);
      self.postMessage({ api, kind: kind.ready }, []);
      setInterval(scan, 60000);
      break;
    case kind.online:
      online = m.channels;
      if (scanning) changed = true;
      else scan();
      break;
    case kind.home:
      if (m.network === service.slack)
        enqueue(() => instance.interact({ home: true }, m.context, m.action));
      break;
    case kind.message: {
      if (!Object.values(service).includes(m.network)) return;
      const { network, text, context } = m;
      if (network === service.slack && m.action && m.replace) {
        enqueue(() => instance.interact({ replace: m.replace! }, context, m.action), network);
        return;
      }
      if (context !== undefined || !/^(?:refresh)?$/i.test(text.trim())) {
        enqueue(() => instance.reply(network, text, context), network);
        return;
      }
      if (waiting.has(network)) return;
      const timer = setTimeout(() => {
        void post(
          network,
          "Preparing today’s report. I’ll send it here when the analysis finishes.",
          "progress",
        );
      }, 350);
      waiting.set(network, timer);
      enqueue(async () => {
        if (waiting.get(network) !== timer) return;
        try {
          await instance.reply(network, text);
        } finally {
          clearTimeout(timer);
          if (waiting.get(network) === timer) waiting.delete(network);
        }
      }, network);
      break;
    }
  }
});
