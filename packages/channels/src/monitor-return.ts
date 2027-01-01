import { MonitorStore, type Monitor } from "@gettomo/core";
import { Effect } from "effect";
import type { Execute } from "./config.ts";
const day = 86400000;
export const recent = (m: Monitor) => !m.endedAt || Date.parse(m.endedAt) >= Date.now() - day;
export const plain = (value: string) => value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ");
export const summary = (m: Monitor, result = m.lastText, separator = "·") =>
  `#m${m.id} ${plain(m.title)} ${separator} ${m.state} · ${plain(result ?? "No result yet")}`;
export const list = (execute: Execute) =>
  execute(
    MonitorStore.use((store) =>
      store.snapshot
        ? store.snapshot()
        : Effect.map(store.list(), (entries) => ({ generation: "", entries })),
    ),
  );
