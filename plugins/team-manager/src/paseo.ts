import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { runtime } from "@gettomo/sdk";
import { dayMs, key, phase, type Inventory, type Work } from "./work.ts";

export async function paseo(
  input: Inventory,
  url: string,
  now: number,
  details: boolean,
  retained: Set<string>,
) {
  const client = new DaemonClient({
    url,
    clientId: "gettomo-team-manager",
    reconnect: { enabled: false },
    connectTimeoutMs: 4000,
  });
  try {
    await client.connect();
    const host = (await client.listHosts()).self?.serverId;
    if (!host) throw Error("Missing host");
    const source = runtime.paseo;
    let cursor: string | undefined;
    const seen = new Set<string>();
    const pending: Array<() => Promise<void>> = [];
    do {
      const page = await client.fetchAgents({
        scope: "active",
        page: cursor ? { cursor, limit: 200 } : { limit: 200 },
        timeout: 6000,
      });
      for (const { agent: a } of page.entries) {
        if (a.archivedAt || a.internal) continue;
        const state =
          a.pendingPermissions.length ||
          (a.attentionReason === "permission" && a.status !== "closed" && a.requiresAttention)
            ? phase.blocked
            : a.activeTurn ||
                a.nextTurnPending ||
                a.status === "running" ||
                a.status === "initializing"
              ? phase.running
              : a.attentionReason === "error" || a.status === "error"
                ? phase.failed
                : a.attentionReason === "finished" || a.status === "idle"
                  ? phase.finished
                  : phase.unknown;
        const item: Work = {
          source,
          host,
          id: a.id,
          cwd: a.cwd,
          title: a.title ?? "Untitled session",
          reply: "",
          phase: state,
          updated: a.attentionTimestamp || a.updatedAt,
          ...(a.pendingPermissions.length
            ? { request: a.pendingPermissions.map((request) => request.id).join(",") }
            : {}),
        };
        input.items.push(item);
        if (!details) continue;
        if (a.nextTurnPending || a.activeTurn)
          pending.push(async () => {
            const q = await client.listAgentQueue(a.id, { timeout: 3000 });
            for (const msg of q.items)
              input.items.push({
                ...item,
                id: a.id + "/queue/" + msg.id,
                title: "Queued · " + item.title,
                phase: phase.queued,
                updated: msg.enqueuedAt,
              });
          });
        if (a.backgroundWork?.count)
          pending.push(async () => {
            for (const job of await client.listAgentBackgroundWork(a.id, { timeout: 3000 }))
              input.items.push({
                ...item,
                id: a.id + "/job/" + job.id,
                title: job.description || job.kind,
                phase: phase.running,
                updated: job.startedAt,
              });
          });
        if (
          state === phase.finished &&
          (now - Date.parse(item.updated) < dayMs || retained.has(key(item)))
        )
          pending.push(async () => {
            const tail = await client.fetchAgentTimeline(a.id, {
              direction: "tail",
              limit: 1,
              wholeTurns: true,
              timeout: 4000,
            });
            const user = tail.entries.findLast((e) => e.item.type === "user_message");
            const last = tail.entries.findLast((e) => e.item.type === "assistant_message");
            if (
              tail.agentId !== a.id ||
              tail.gap ||
              tail.staleCursor ||
              tail.reset ||
              tail.hasNewer ||
              tail.error ||
              tail.agent?.activeTurn ||
              !user?.turnId ||
              last?.turnId !== user.turnId ||
              last.item.type !== "assistant_message" ||
              last.seqStart <= user.seqEnd
            )
              throw Error("Unverified tail");
            item.reply = last.item.text.slice(-1800);
          });
      }
      cursor = page.pageInfo.hasMore ? (page.pageInfo.nextCursor ?? undefined) : undefined;
      if (page.pageInfo.hasMore && (!cursor || seen.has(cursor)))
        throw Error("Incomplete directory");
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (!details) return;
    for (const job of (
      await client.scheduleList().catch(() => {
        input.missing.push("Paseo schedules");
        return { schedules: [] };
      })
    ).schedules) {
      input.items.push({
        source,
        host,
        id: "schedule/" + job.id,
        cwd: job.target.type === "new-agent" ? job.target.config.cwd : "",
        title: job.name ?? "Schedule",
        reply: "",
        updated: job.updatedAt,
        phase: job.status === "active" ? phase.queued : phase.unknown,
      });
    }
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        for (let read = pending.shift(); read; read = pending.shift())
          await read().catch(() => input.missing.push("Paseo details"));
      }),
    );
  } finally {
    await client.close();
  }
}
