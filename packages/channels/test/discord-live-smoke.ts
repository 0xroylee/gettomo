import { record, type Data } from "../src/bot-api.ts";
import { discordId } from "../src/state.ts";
import { resolvePhaseReaction, stopCustomId } from "../src/turn-ux.ts";
import {
  hardenedFetchOptions,
  isEnabled,
  openLiveWebSocket,
  SmokeError,
  smokeSession,
  socketFrames,
  type OpenWebSocket,
  type SmokeEnv,
  type SmokeFetch,
} from "./live-smoke-common.ts";

const gatewayUrl = "wss://gateway.discord.gg/?v=10&encoding=json";
const validToken = (value: string | undefined): value is string =>
  !!value && value.length <= 256 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);

function resumeUrl(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^wss:\/\/(gateway|gateway-[a-z0-9-]+)\.discord\.gg\/?$/.test(value)
  )
    throw new SmokeError("Gateway READY returned an untrusted resume URL.");
  return new URL("/?v=10&encoding=json", value).href;
}

function gatewayFrames(socket: ReturnType<typeof socketFrames>) {
  let pendingAcks = 0;
  const heartbeat = (seq: number | null) => {
    socket.send({ op: 1, d: seq });
    pendingAcks++;
  };
  return {
    send: socket.send,
    close: socket.close,
    heartbeat,
    async next(seq: number | null, waitForHeartbeats = false): Promise<Data> {
      for (;;) {
        const frame = await socket.next();
        if (frame["op"] === 1) heartbeat(seq);
        else if (frame["op"] === 11) {
          if (pendingAcks === 0)
            throw new SmokeError("Gateway returned an unsolicited heartbeat ACK.");
          pendingAcks--;
          if (waitForHeartbeats && pendingAcks === 0) return frame;
        } else return frame;
      }
    },
  };
}

async function gatewayCheck(
  timing: ReturnType<typeof smokeSession>["timing"],
  open: OpenWebSocket,
  token: string,
  botId: string,
  friend: boolean,
) {
  const connect = async <T>(
    url: string,
    seq: number | null,
    work: (socket: ReturnType<typeof gatewayFrames>) => Promise<T>,
    code?: number,
  ) => {
    let socket: ReturnType<typeof gatewayFrames> | undefined;
    try {
      await timing.time(friend ? "Friend Gateway HELLO" : "Gateway HELLO", "WS", url, async () => {
        socket = gatewayFrames(socketFrames(open, url, AbortSignal.timeout(10000)));
        const hello = await socket.next(seq);
        const interval = record(hello["d"])["heartbeat_interval"];
        if (
          hello["op"] !== 10 ||
          typeof interval !== "number" ||
          !Number.isFinite(interval) ||
          interval < 100
        )
          throw new SmokeError("Gateway HELLO returned unexpected heartbeat evidence.");
      });
      return await work(socket!);
    } finally {
      // A normal close invalidates the session. A 4000 close allows RESUME.
      socket?.close(code);
    }
  };

  const ready = await connect(
    gatewayUrl,
    null,
    async (socket) => {
      const identity = await timing.time(
        friend ? "Friend Gateway IDENTIFY" : "Gateway IDENTIFY",
        "WS",
        gatewayUrl,
        async () => {
          socket.send({
            op: 2,
            d: {
              token,
              intents: 512 | 4096,
              properties: {
                os: process.platform,
                browser: "gettomo-smoke",
                device: "gettomo-smoke",
              },
            },
          });
          const frame = await socket.next(null);
          const data = record(frame["d"]);
          const session = data["session_id"];
          const readySeq = frame["s"];
          if (
            frame["op"] !== 0 ||
            frame["t"] !== "READY" ||
            record(data["user"])["id"] !== botId ||
            typeof session !== "string" ||
            !session.trim() ||
            typeof readySeq !== "number" ||
            !Number.isSafeInteger(readySeq) ||
            readySeq < 0
          )
            throw new SmokeError(
              "Gateway READY returned unexpected session or bot identity evidence.",
            );
          return { session, seq: readySeq, url: resumeUrl(data["resume_gateway_url"]) };
        },
      );
      if (!friend) {
        identity.seq = await timing.time("Gateway heartbeat", "WS", gatewayUrl, async () => {
          let seq = identity.seq;
          socket.heartbeat(seq);
          for (;;) {
            const ack = await socket.next(seq, true);
            if (ack["op"] === 11) return seq;
            const nextSeq = ack["s"];
            if (
              ack["op"] !== 0 ||
              typeof nextSeq !== "number" ||
              !Number.isSafeInteger(nextSeq) ||
              nextSeq <= seq
            )
              throw new SmokeError("Gateway heartbeat did not receive an ACK.");
            seq = nextSeq;
          }
        });
      }
      return identity;
    },
    friend ? undefined : 4000,
  );
  if (friend) return;

  await connect(ready.url, ready.seq, (socket) =>
    timing.time("Gateway RESUME", "WS", ready.url, async () => {
      socket.send({ op: 6, d: { token, session_id: ready.session, seq: ready.seq } });
      let replaySeq = ready.seq;
      for (;;) {
        const frame = await socket.next(replaySeq);
        if (frame["op"] !== 0) throw new SmokeError("Gateway refused to resume the session.");
        const seq = frame["s"];
        if (frame["t"] === "RESUMED") {
          if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < replaySeq)
            throw new SmokeError(
              "Gateway returned invalid or regressing resume sequence evidence.",
            );
          return;
        }
        if (typeof frame["t"] !== "string" || frame["t"] === "READY")
          throw new SmokeError("Gateway returned unexpected replay evidence.");
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > replaySeq)
          replaySeq = seq;
      }
    }),
  );
}

const validId = (value: unknown): value is string =>
  discordId(value) && BigInt(value) <= 18446744073709551615n;

const quietMessage = (content: string) => ({
  content,
  allowed_mentions: { parse: [], replied_user: false },
  flags: (1 << 2) | (1 << 12), // SUPPRESS_EMBEDS and SUPPRESS_NOTIFICATIONS
});

const stopComponents = (customId: string) => [
  {
    type: 1,
    components: [{ type: 2, style: 4, label: "Stop", custom_id: customId }],
  },
];

function hasDiscordStopButton(components: unknown, customId: string): boolean {
  if (!Array.isArray(components) || components.length !== 1) return false;
  const row = record(components[0]);
  const buttons = row["components"];
  if (row["type"] !== 1 || !Array.isArray(buttons) || buttons.length !== 1) return false;
  const button = record(buttons[0]);
  return (
    button["type"] === 2 &&
    button["style"] === 4 &&
    button["label"] === "Stop" &&
    button["custom_id"] === customId
  );
}

export async function discordLiveSmoke(
  env: SmokeEnv,
  fetchDiscord?: SmokeFetch,
  openWebSocket?: OpenWebSocket,
): Promise<string> {
  if (!isEnabled(env["GETTOMO_DISCORD_LIVE_TEST"])) {
    throw new SmokeError("Set GETTOMO_DISCORD_LIVE_TEST=1 to enable the Discord live smoke.");
  }
  const token = env["DISCORD_BOT_TOKEN"];
  const friendToken = env["GETTOMO_DISCORD_LIVE_FRIEND_BOT_TOKEN"];
  const guildId = env["GETTOMO_DISCORD_LIVE_GUILD_ID"];
  const channelId = env["GETTOMO_DISCORD_LIVE_CHANNEL_ID"];
  if (!validToken(token))
    throw new SmokeError("Set DISCORD_BOT_TOKEN to the raw token of a dedicated Discord bot.");
  if (friendToken !== undefined && !validToken(friendToken))
    throw new SmokeError(
      "Set GETTOMO_DISCORD_LIVE_FRIEND_BOT_TOKEN to the raw token of a dedicated Friend bot.",
    );
  if (!validId(guildId) || !validId(channelId))
    throw new SmokeError(
      "Set GETTOMO_DISCORD_LIVE_GUILD_ID and GETTOMO_DISCORD_LIVE_CHANNEL_ID to valid Discord IDs.",
    );

  // A custom fetch alone keeps the legacy REST-only test entry point offline.
  const open = openWebSocket ?? (fetchDiscord === undefined ? openLiveWebSocket : undefined);
  const fetchApi = fetchDiscord ?? fetch;
  const {
    marker,
    timing,
    fail,
    request: http,
    finish,
  } = smokeSession("Discord", [token, friendToken ?? ""], fetchApi);
  const channel = "channels/" + channelId;
  const request = (
    step: string,
    path: string,
    body?: Data,
    authorization = token,
    method = body ? "POST" : "GET",
  ) =>
    http(step, method, "https://discord.com/api/v10/" + path, {
      authorization: "Bot " + authorization,
      ...(body ? { body } : {}),
      ...(method !== "GET" ? { write: true } : {}),
    });

  const checkReactions = async (starterId: string) => {
    const emoji = encodeURIComponent(resolvePhaseReaction("running", "discord"));
    const reactionUrl =
      "https://discord.com/api/v10/" +
      channel +
      "/messages/" +
      starterId +
      "/reactions/" +
      emoji +
      "/@me";
    const added = await timing.time("Add phase reaction", "PUT", reactionUrl, async (entry) => {
      const response = await fetchApi(reactionUrl, {
        ...hardenedFetchOptions(),
        method: "PUT",
        headers: { Authorization: "Bot " + token },
      }).catch(() =>
        fail(
          "Add phase reaction",
          "No Discord API response. Check HTTPS connectivity and timeouts.",
        ),
      );
      entry.status = response.status;
      const requestId = response.headers.get("x-request-id");
      if (requestId && /^[\w-]{1,80}$/.test(requestId)) entry.requestId = requestId;
      void response.body?.cancel().catch(() => {});
      if (response.status === 403) {
        entry.note = "skipped";
        console.warn(
          "Discord reaction skipped (HTTP 403: grant Add Reactions to enable phase reactions).",
        );
        return false;
      }
      if (response.status !== 204) {
        const advice: Record<number, string> = {
          401: "Check the bot or app token.",
          404: "Check IDs and bot access.",
          429: "Wait before running again.",
        };
        return fail(
          "Add phase reaction",
          "Discord returned HTTP " +
            response.status +
            ". " +
            (advice[response.status] ?? "Check API status."),
        );
      }
      return true;
    });
    if (!added) return;
    if (fetchDiscord === undefined) await Bun.sleep(275);
    await http("Clear phase reaction", "DELETE", reactionUrl, {
      authorization: "Bot " + token,
      write: true,
    });
  };

  return finish(async () => {
    const bot = await request("Verify bot", "users/@me");
    const botId = bot["id"];
    if (!validId(botId) || bot["bot"] !== true) {
      return fail("Verify bot", "The authenticated identity is not a Discord bot.");
    }
    const destination = await request("Verify destination", channel);
    if (
      destination["id"] !== channelId ||
      destination["guild_id"] !== guildId ||
      destination["type"] !== 0
    ) {
      return fail(
        "Verify destination",
        "Use a dedicated server text channel in the specified guild.",
      );
    }

    if (open) await gatewayCheck(timing, open, token, botId, false);
    if (friendToken !== undefined) {
      const friend = await request("Verify Friend bot", "users/@me", undefined, friendToken);
      const friendId = friend["id"];
      if (!validId(friendId) || friend["bot"] !== true || friendId === botId)
        return fail("Verify Friend bot", "Use a separate Discord bot for the Friend identity.");
      if (open) await gatewayCheck(timing, open, friendToken, friendId, true);
    }

    const matchesMessage = (data: Data, expectedChannel: string, content: string) =>
      data["channel_id"] === expectedChannel &&
      (data["guild_id"] === undefined || data["guild_id"] === guildId) &&
      record(data["author"])["id"] === botId &&
      record(data["author"])["bot"] === true &&
      data["content"] === content;

    const starter = await request("Post starter", channel + "/messages", quietMessage(marker));
    const starterId = starter["id"];
    if (
      !validId(starterId) ||
      starterId === channelId ||
      !matchesMessage(starter, channelId, marker)
    ) {
      return fail("Verify starter", "Discord returned unexpected message evidence.");
    }
    await checkReactions(starterId);
    const thread = await request(
      "Create public thread",
      channel + "/messages/" + starterId + "/threads",
      {
        name: marker,
      },
    );
    if (
      thread["id"] !== starterId ||
      thread["parent_id"] !== channelId ||
      thread["guild_id"] !== guildId ||
      thread["owner_id"] !== botId ||
      thread["type"] !== 11
    ) {
      return fail("Verify public thread", "Discord returned unexpected thread evidence.");
    }
    const threadMessages = "channels/" + starterId + "/messages";
    const stopId = stopCustomId(1);
    const content = marker + " delivery check";
    const reply = await request("Post thread card", threadMessages, {
      ...quietMessage(content),
      components: stopComponents(stopId),
    });
    const replyId = reply["id"];
    if (
      !validId(replyId) ||
      replyId === starterId ||
      !matchesMessage(reply, starterId, content) ||
      !hasDiscordStopButton(reply["components"], stopId)
    ) {
      return fail("Verify thread card", "Discord returned unexpected Stop card evidence.");
    }
    const updated = marker + " updated check";
    const edited = await request(
      "Edit thread card",
      threadMessages + "/" + replyId,
      {
        content: updated,
        flags: 4,
        allowed_mentions: { parse: [], replied_user: false },
        components: [],
      },
      token,
      "PATCH",
    );
    if (
      edited["id"] !== replyId ||
      !matchesMessage(edited, starterId, updated) ||
      !Array.isArray(edited["components"]) ||
      edited["components"].length !== 0
    ) {
      return fail("Verify card edit", "Discord did not clear the Stop button component.");
    }
    const readback = await request("Read thread message", threadMessages + "/" + replyId);
    if (
      readback["id"] !== replyId ||
      !matchesMessage(readback, starterId, updated) ||
      !Array.isArray(readback["components"]) ||
      readback["components"].length !== 0
    ) {
      return fail("Verify readback", "Discord returned unexpected delivery evidence.");
    }
    if (isEnabled(env["GETTOMO_DISCORD_LIVE_CLEANUP"])) {
      for (const path of [
        threadMessages + "/" + replyId,
        "channels/" + starterId,
        channel + "/messages/" + starterId,
      ]) {
        try {
          await http("Cleanup", "DELETE", "https://discord.com/api/v10/" + path, {
            authorization: "Bot " + token,
            write: true,
          });
        } catch {
          console.warn("Discord cleanup failed. Inspect the destination for " + marker + ".");
        }
      }
    }
  });
}

if (import.meta.main) {
  try {
    const marker = await discordLiveSmoke(process.env);
    console.log(
      "Discord live smoke verified bot, Gateway resume, public thread and delivery. " + marker,
    );
  } catch (error) {
    console.error(
      error instanceof SmokeError ? error.message : "Unexpected Discord live smoke error.",
    );
    process.exitCode = 1;
  }
}
