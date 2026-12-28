import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { SocketModeClient } from "@slack/socket-mode";
import { WebAPIPlatformError, WebAPIRateLimitedError, type WebClient } from "@slack/web-api";
import { Lab, type Owner } from "./lab.ts";
import type { Connection } from "./team.ts";

const rejection = {
  blocks: "invalid_blocks",
  scope: "missing_scope",
  channel: "channel_not_found",
  auth: "invalid_auth",
  rate: "ratelimited",
} as const;
export type Binding = Pick<Owner, "workspace" | "app" | "user">;

export async function openDm(config: Connection, binding: Binding, web: WebClient) {
  const auth = await web.auth.test();
  if (
    auth.team_id !== binding.workspace ||
    !auth.user_id ||
    !auth.bot_id ||
    auth.user_id === binding.user
  )
    throw new Error("Wrong Slack identity");
  const dm = await web.conversations.open({ users: binding.user });
  const channel = dm.channel?.id;
  if (!channel?.startsWith("D")) throw new Error("Owner DM unavailable");
  const owner = { ...binding, bot: auth.user_id, channel };
  const lab = new Lab(config, owner, {
    async post(post) {
      const { postMessage } = web.chat;
      const reply = await postMessage({
        ...post,
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
      }).catch((error: unknown) => {
        if (
          error instanceof WebAPIRateLimitedError ||
          (error instanceof WebAPIPlatformError &&
            Object.values(rejection).some((reason) => reason === error.data.error))
        )
          return null;
        throw error;
      });
      if (!reply) return null;
      if (typeof reply.ts !== "string" || reply.channel !== channel)
        throw new Error("Missing Slack receipt");
      return reply.ts;
    },
  });
  return {
    lab,
    reconcile: (id: string) =>
      lab.reconcile(id, async (root, label) => {
        const seen = new Set<string>();
        let match: string | null = null;
        let cursor: string | undefined;
        do {
          const page = await web.conversations.replies({ channel, ts: root, limit: 15, cursor });
          for (const msg of page.messages ?? []) {
            if (msg.user !== owner.bot || msg.thread_ts !== root || msg.text !== label) continue;
            if (match || !msg.ts) return null;
            match = msg.ts;
          }
          cursor = page.response_metadata?.next_cursor;
          if (!cursor && page.has_more) return null;
          if (cursor) {
            if (seen.has(cursor)) return null;
            seen.add(cursor);
          }
        } while (cursor);
        return match;
      }),
  };
}

export function receive(lab: Lab, { body, ack }: { body: unknown; ack: () => Promise<void> }) {
  try {
    const id = lab.accept(body);
    if (id) console.info(id, "received");
    else if (lab.feedback(body)) console.info("Feedback recorded");
    void ack().catch(() => console.error("Slack ACK failed. Redelivery is safe."));
  } catch {
    console.error("Could not persist a Slack event. Leaving it unacknowledged.");
  }
}
export async function connect(
  config: Connection,
  binding: Binding,
  web: WebClient,
  socket: SocketModeClient,
) {
  // Hold a separate SQLite write lock so reports and reconciliation stay available.
  const lock = new Database(join(config.home, "listener.db"), { create: true });
  let lab: Lab;
  try {
    lock.exec("BEGIN IMMEDIATE");
    ({ lab } = await openDm(config, binding, web));
  } catch (error) {
    lock.close();
    throw error;
  }
  socket.on("slack_event", (event) => receive(lab, event));
  const close = async () => {
    try {
      await socket.disconnect();
    } finally {
      lab.close();
      lock.close();
    }
  };
  try {
    await socket.start();
  } catch (error) {
    await close();
    throw error;
  }
  return { lab, close };
}
