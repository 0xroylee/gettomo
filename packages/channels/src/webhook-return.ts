import { monitorState, type Monitor } from "@gettomo/core";
import type { Database } from "bun:sqlite";
import type { Execute } from "./config.ts";
import { list, recent, summary } from "./monitor-return.ts";
import {
  access,
  delivery,
  openWebhook,
  target,
  validTarget,
  unsentCodes,
  type State,
  type Target,
} from "./webhook-store.ts";

function retryAfter(value: string | null) {
  if (!value) return;
  const delay = /^\d+$/.test(value)
    ? Number(value) * 1000
    : /GMT$/i.test(value)
      ? Date.parse(value) - Date.now()
      : NaN;
  return Number.isNaN(delay) ? undefined : Date.now() + Math.min(3600000, Math.max(0, delay));
}
interface Outcome {
  state: State;
  detail: string;
  retry?: number;
}
const pending = (detail: string, retry = Date.now() + 60000): Outcome => ({
  state: delivery.pending,
  detail,
  retry,
});
async function post(m: Monitor, t: Target, version: string, stop: AbortSignal): Promise<Outcome> {
  if (!validTarget(t)) return pending("INVALID_TARGET");
  const signal = AbortSignal.any([stop, AbortSignal.timeout(10000)]);
  try {
    const response = await fetch(t.url, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "gettomo/" + version,
        ...(t.key ? { Authorization: "Bearer " + t.key } : {}),
      },
      body: JSON.stringify({
        event: "monitor.ended",
        monitor: {
          id: "#m" + m.id,
          number: m.id,
          title: m.title,
          recipe: m.recipe,
          state: m.state,
          text: m.lastText,
          endedAt: m.endedAt,
        },
        message: summary(m, m.lastText, "—"),
      }),
    });
    void response.body?.cancel().catch(() => undefined);
    const status = response.status;
    const detail = "HTTP " + status;
    if (status === 429 || status === 503) {
      const retry = retryAfter(response.headers.get("retry-after"));
      if (retry !== undefined) return pending(detail, retry);
    }
    return {
      detail,
      state: response.ok
        ? delivery.sent
        : status >= 300 && status < 500
          ? delivery.refused
          : delivery.unconfirmed,
    };
  } catch (error) {
    if (signal.aborted) return { state: delivery.unconfirmed, detail: "TIMEOUT" };
    const code = (error as { code?: string }).code;
    const unsent = unsentCodes.find((value) => value === code);
    if (unsent) return pending(unsent);
    if (code === "ConnectionRefused") return pending("ECONNREFUSED");
    return {
      state: delivery.unconfirmed,
      detail: code === "ECONNRESET" ? "ECONNRESET" : "UNKNOWN",
    };
  }
}

function claim(db: Database, m: Monitor, generation: string) {
  const ids = [m.id, generation];
  const row = db
    .query<{ state: State; retry_at: number | null }, [number, string]>(
      "SELECT state,retry_at FROM deliveries WHERE id=? AND generation=?",
    )
    .get(m.id, generation);
  if (row && row.state !== delivery.pending) return;
  const now = Date.now();
  if (row && !recent(m)) {
    db.run(
      "UPDATE deliveries SET state='expired',time=?,retry_at=NULL WHERE id=? AND generation=?",
      [now, ...ids],
    );
    return;
  }
  if (row?.retry_at && row.retry_at > now) return;
  const current = target(db);
  if (!current) return;
  const state = recent(m) ? delivery.posting : delivery.skipped;
  db.run("INSERT OR REPLACE INTO deliveries VALUES(?,?,?,?,'',NULL)", [...ids, state, now]);
  return state === delivery.posting ? current : undefined;
}

export function startWebhook(home: string, execute: Execute, version: string) {
  let running: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let store: Database | undefined;
  const abort = new AbortController();
  const close = () => {
    store?.close();
    store = undefined;
  };
  async function pass() {
    const db = openWebhook(home, access.bridge);
    if (!db) return;
    store = db;
    // Only the elected bridge runs passes, serially. An outstanding claim lost its answer.
    db.run(
      "UPDATE deliveries SET state='unconfirmed',time=?,detail='INTERRUPTED' WHERE state='posting'",
      [Date.now()],
    );
    if (!target(db) && !db.query("SELECT 1 FROM deliveries WHERE state='pending' LIMIT 1").get())
      return;
    const { generation, entries } = await list(execute);
    if (draining) return;
    const take = db.transaction((m: Monitor) => claim(db, m, generation));
    for (const [index, m] of entries.entries()) {
      if (index && index % 50 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (draining) return;
      if (!("state" in m) || !m.endedAt || m.state === monitorState.stopped) continue;
      const current = take.immediate(m);
      if (!current) continue;
      const result = await post(m, current, version, abort.signal);
      if (abort.signal.aborted) return;
      db.run(
        "UPDATE deliveries SET state=?,time=?,detail=?,retry_at=? WHERE id=? AND generation=? AND state='posting'",
        [result.state, Date.now(), result.detail, result.retry ?? null, m.id, generation],
      );
    }
  }
  const tick = () => {
    if (!running && !draining)
      running = pass()
        .catch(() => undefined)
        .finally(() => {
          close();
          running = undefined;
        });
  };
  const timer = setInterval(tick, 1000);
  tick();
  async function drain() {
    clearInterval(timer);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      running,
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 7000);
      }),
    ]);
    clearTimeout(deadline);
    abort.abort();
    close();
  }
  return () => (draining ??= drain());
}
