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
  validReceipt,
  saveReceipt,
  type Receipt,
  type State,
  type Target,
} from "./webhook-store.ts";
import { maxRetryDelay, minRetryDelay, retryAfter } from "./webhook-retry.ts";

interface Outcome {
  state: State;
  detail: string;
  retry?: number;
}
const pending = (detail: string): Outcome => ({
  state: delivery.pending,
  detail,
});
async function post(m: Monitor, t: Target, version: string, stop: AbortSignal): Promise<Outcome> {
  if (!validTarget(t)) return pending("INVALID_TARGET");
  const signal = AbortSignal.any([stop, AbortSignal.timeout(10000)]);
  try {
    const response = await fetch(t.url, {
      method: "POST",
      redirect: "manual",
      verbose: false,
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
    if (!Number.isInteger(status) || status < 100 || status > 599)
      return { state: delivery.unconfirmed, detail: "UNKNOWN" };
    const detail = "HTTP " + status;
    if (status === 429 || status === 503) {
      const retry = retryAfter(response.headers.get("retry-after"));
      if (retry !== undefined) return { state: delivery.pending, detail, retry };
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

function lookup(db: Database, id: number, generation: string) {
  return db
    .query<Receipt, [number, string]>("SELECT * FROM deliveries WHERE id=? AND generation=?")
    .get(id, generation);
}

// The elected bridge runs passes serially. Recover lost answers and expire
// retries even when the target or the original monitor store is gone.
function recover(db: Database) {
  const time = Date.now();
  const rows = db
    .query<Receipt, [number]>(
      "SELECT * FROM deliveries WHERE state='posting' OR (state='pending' AND deadline<=?)",
    )
    .all(time);
  for (const row of rows) {
    if (!validReceipt(row)) continue;
    if (row.state === delivery.posting)
      saveReceipt(db, { ...row, time, state: delivery.unconfirmed, detail: "INTERRUPTED" });
    else saveReceipt(db, { ...row, time, state: delivery.expired, retry_at: null });
  }
}

function claim(db: Database, m: Monitor, generation: string) {
  if (!m.endedAt) return;
  const row = lookup(db, m.id, generation);
  const time = Date.now();
  const deadline = Date.parse(m.endedAt) + 86400000;
  if (row) {
    if (!validReceipt(row) || row.state !== delivery.pending) return;
    if (row.deadline <= time || !recent(m)) {
      saveReceipt(db, { ...row, time, state: delivery.expired, retry_at: null });
      return;
    }
    if (row.deadline !== deadline || row.retry_at === null || row.retry_at > time) return;
  }
  const current = target(db);
  if (!current) return;
  const state = recent(m) ? delivery.posting : delivery.skipped;
  saveReceipt(db, { id: m.id, generation, state, time, deadline, detail: "", retry_at: null });
  return state === delivery.posting ? current : undefined;
}

function settle(db: Database, id: number, generation: string, result: Outcome) {
  const row = lookup(db, id, generation);
  if (!row || !validReceipt(row) || row.state !== delivery.posting) return;
  const time = Date.now();
  const retry_at =
    result.state === delivery.pending
      ? Math.min(time + maxRetryDelay, Math.max(time + minRetryDelay, result.retry ?? time))
      : null;
  saveReceipt(db, { ...row, time, state: result.state, detail: result.detail, retry_at });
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
    db.transaction(() => recover(db)).immediate();
    if (!target(db)) return;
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
      db.transaction(() => settle(db, m.id, generation, result)).immediate();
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
