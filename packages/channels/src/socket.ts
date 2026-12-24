import { SlackAdapter } from "@chat-adapter/slack";
import { ConsoleLogger } from "chat";

import { record } from "./bot-api.ts";
import { isPairingCodeDmText } from "./pairing-code.ts";
import { formatChat } from "./format.ts";

const slackApiUrl = "https://slack.com/api/";

const label = (text: string) => ({ type: "plain_text" as const, text });

export interface Tokens {
  botToken: string;
  appToken: string;
}
export interface DiscordDelivery {
  threadRoot?: string;
  verify: () => Promise<boolean>;
}
export type SlashAck = (response?: {
  response_type: "ephemeral" | "in_channel";
  text: string;
}) => Promise<void>;
type SlashListener = (body: Record<string, unknown>, ack: SlashAck) => Promise<void>;
export interface PostedMessage {
  channel: string;
  stamp: string;
}

export type SlackIdentity =
  | { readonly username: string; readonly iconUrl: string; readonly iconEmoji?: never }
  | { readonly username: string; readonly iconEmoji: string; readonly iconUrl?: never };

const authorship = (identity?: SlackIdentity) =>
  !identity
    ? {}
    : typeof identity.iconUrl === "string"
      ? { username: identity.username, icon_url: identity.iconUrl }
      : { username: identity.username, icon_emoji: identity.iconEmoji };

function missingCustomizeScope(error: unknown): "confirmed" | "ambiguous" | false {
  const detail = record(error);
  const data = record(detail["data"]);
  if (detail["code"] !== "slack_webapi_platform_error" || data["error"] !== "missing_scope")
    return false;
  const needed = data["needed"];
  if (needed === undefined || needed === "") return "ambiguous";
  return typeof needed === "string" &&
    needed.split(",").some((scope) => scope.trim() === "chat:write.customize")
    ? "confirmed"
    : false;
}

export interface Transport {
  listChannels?(): Promise<readonly { id: string; name: string }[]>;
  identity(): Promise<{ team: string; bot: string }>;
  verifyApp(token: string): Promise<void>;
  channel(name: string): Promise<string | null>;
  listen(
    receive: (body: Record<string, unknown>) => void,
    action: (body: Record<string, unknown>) => void,
    slash?: SlashListener,
  ): Promise<void>;
  card(
    owner: string,
    token: string,
    text: string,
  ): Promise<{ channel: string; stamp: string; app: string }>;
  resolveCard(channel: string, stamp: string, text: string): Promise<void>;
  direct(owner: string, text: string): Promise<void>;
  post(
    channel: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    discordDelivery?: DiscordDelivery,
    formatted?: boolean,
    identity?: SlackIdentity,
  ): Promise<void | PostedMessage>;
  edit?(
    channel: string,
    stamp: string,
    text: string,
    authorized: () => boolean,
    formatted?: boolean,
  ): Promise<boolean>;
  ephemeral?(
    channel: string,
    user: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    formatted?: boolean,
    identity?: SlackIdentity,
  ): Promise<void>;
  channelPrivate?(channel: string): Promise<boolean>;
  ownerDmChannel?(owner: string): Promise<string | null>;
  disconnect(): Promise<void>;
}

// Keep Slack's envelope until the owner, workspace and Slack Connect checks
// pass. The generic Chat message path acknowledges before durable ingestion.
export class SlackSocket extends SlackAdapter implements Transport {
  private receive?: (body: Record<string, unknown>) => void;
  private slash?: SlashListener | undefined;
  private action?: (body: Record<string, unknown>) => void;
  private customizeUnsupported = false;
  constructor(tokens: Tokens) {
    super({
      appToken: tokens.appToken,
      botToken: tokens.botToken,
      mode: "socket",
      apiUrl: slackApiUrl,
      logger: new ConsoleLogger("silent"),
      webClientOptions: {
        timeout: 8000,
        retryConfig: { retries: 0 },
        rejectRateLimitedCalls: true,
      },
    });
  }
  async identity() {
    const { team_id: team, user_id: bot, bot_id } = await this.webClient.auth.test();
    if (!team || !bot || !bot_id) throw new Error("Expected Slack bot");
    return { team, bot };
  }
  async verifyApp(token: string) {
    await this.openSocketUrl(token);
  }
  async openSocketUrl(token: string, signal?: AbortSignal): Promise<string> {
    const deadline = AbortSignal.timeout(8000);
    const response = await fetch((this.slackApiUrl ?? slackApiUrl) + "apps.connections.open", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) throw new Error("Expected Socket Mode URL");
    const body = await response.json();
    if (
      !body ||
      typeof body !== "object" ||
      !("ok" in body) ||
      body.ok !== true ||
      !("url" in body) ||
      typeof body.url !== "string"
    )
      throw new Error("Expected Socket Mode URL");
    const apiOrigin = new URL(this.slackApiUrl ?? slackApiUrl);
    const socketUrl = new URL(body.url);
    const slackHost = socketUrl.hostname.endsWith(".slack.com");
    const loopback = apiOrigin.protocol === "http:" && apiOrigin.hostname === "127.0.0.1";
    const valid = loopback
      ? ["ws:", "wss:"].includes(socketUrl.protocol) &&
        (socketUrl.hostname === "127.0.0.1" || slackHost)
      : socketUrl.protocol === "wss:" && slackHost;
    if (!valid) throw new Error("Expected Slack Socket Mode URL");
    return body.url;
  }
  private async *memberChannels() {
    let cursor = "";
    do {
      const page = await this.webClient.conversations.list({
        cursor,
        types: "public_channel,private_channel",
        exclude_archived: true,
        limit: 200,
      });
      for (const item of page.channels ?? []) {
        if (
          item.id &&
          item.name &&
          item.is_member === true &&
          !item.is_archived &&
          !item.is_ext_shared &&
          !item.is_shared
        ) {
          yield { id: item.id, name: item.name, isPrivate: item.is_private === true };
        }
      }
      cursor = page.response_metadata?.next_cursor ?? "";
    } while (cursor);
  }
  async listChannels() {
    const channels = [];
    for await (const channel of this.memberChannels()) channels.push(channel);
    return channels.toSorted((a, b) => a.name.localeCompare(b.name));
  }
  async channel(name: string) {
    for await (const item of this.memberChannels()) {
      if (item.id === name || "#" + item.name === name) return item.id;
    }
    return null;
  }
  async listen(
    receive: (body: Record<string, unknown>) => void,
    action: (body: Record<string, unknown>) => void,
    slash?: SlashListener,
  ) {
    this.receive = receive;
    this.action = action;
    this.slash = slash;
    await this.startSocketMode();
  }
  protected override async routeSocketEvent(
    body: Record<string, unknown>,
    type: string,
    ack: SlashAck,
  ) {
    if (type === "slash_commands" && this.slash) return this.slash(body, ack);
    if (type === "events_api") {
      const { channel, text, thread_ts } = record(body["event"]);
      // Leave pairing envelopes for Socket Mode to redeliver to the setup listener.
      if (
        typeof channel === "string" &&
        /^D[A-Z0-9]+$/.test(channel) &&
        thread_ts === undefined &&
        typeof text === "string" &&
        isPairingCodeDmText(text)
      )
        return;
      this.receive?.(body);
    }
    if (type === "interactive") this.action?.(body);
    await ack();
  }
  async card(owner: string, token: string, text: string) {
    const { postMessage: send } = this.webClient.chat;
    const result = await send({
      channel: owner,
      text,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
      blocks: [
        { type: "section", text: label(text) },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              action_id: "friends_allow",
              value: token,
              text: label("Approve once"),
              style: "primary",
              confirm: {
                title: label("Allow this tool once?"),
                text: label(
                  "Check the exact request locally first. This can run a tool on your computer.",
                ),
                confirm: label("Approve once"),
                deny: label("Cancel"),
              },
            },
            {
              type: "button",
              action_id: "friends_deny",
              value: token,
              text: label("Deny"),
              style: "danger",
            },
          ],
        },
      ],
    });
    const app = result.message?.app_id ?? result.message?.bot_profile?.app_id;
    if (!result.channel?.startsWith("D") || !result.ts || !app)
      throw new Error("Unverified Slack card");
    return { channel: result.channel, stamp: result.ts, app };
  }
  async resolveCard(channel: string, stamp: string, text: string) {
    await this.webClient.chat.update({ channel, ts: stamp, text, blocks: [] });
  }
  async direct(owner: string, text: string) {
    if (!/^U[A-Z0-9]+$/.test(owner)) throw new Error("Unverified DM recipient");
    const { postMessage: send } = this.webClient.chat;
    await send({
      channel: owner,
      text,
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
  }
  private readonly ownerDms = new Map<string, Promise<string | null>>();
  ownerDmChannel(owner: string) {
    const cached = this.ownerDms.get(owner);
    if (cached) return cached;
    const open = this.webClient.conversations
      .open({ users: owner, prevent_creation: true })
      .then(({ channel }) => {
        const id = channel?.id;
        return id && /^D[A-Z0-9]+$/.test(id) ? id : null;
      })
      .catch(() => null)
      .then((id) => {
        if (!id) this.ownerDms.delete(owner);
        return id;
      });
    this.ownerDms.set(owner, open);
    return open;
  }
  async channelPrivate(channel: string) {
    if (channel.startsWith("D")) return true;
    const { channel: info } = await this.webClient.conversations.info({ channel });
    return info?.is_member === true && !info.is_archived && !info.is_shared && !info.is_ext_shared;
  }
  private async sendWithIdentity<A>(
    send: (identity?: SlackIdentity) => Promise<A>,
    authorized: () => boolean,
    identity?: SlackIdentity,
  ) {
    if (!identity || this.customizeUnsupported) return send();
    try {
      return await send(identity);
    } catch (error) {
      const missing = missingCustomizeScope(error);
      if (!missing) throw error;
      if (missing === "confirmed") this.customizeUnsupported = true;
      if (!authorized()) return undefined;
      const result = await send();
      this.customizeUnsupported = true;
      return result;
    }
  }
  async post(
    channel: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    _delivery?: DiscordDelivery,
    formatted = false,
    identity?: SlackIdentity,
  ) {
    if (!(await this.channelPrivate(channel)))
      throw new Error("Channel no longer private to workspace");
    // The owner may have revoked sharing while Slack checked membership.
    if (!authorized()) return undefined;
    const { postMessage: send } = this.webClient.chat;
    const payload = {
      channel,
      ...(thread ? { thread_ts: thread } : {}),
      text: formatted ? text : formatChat(text, "slack"),
      unfurl_links: false,
      unfurl_media: false,
    };
    const result = await this.sendWithIdentity(
      (author) => send({ ...payload, ...authorship(author) }),
      authorized,
      identity,
    );
    return result?.channel && result.ts ? { channel: result.channel, stamp: result.ts } : undefined;
  }
  async edit(
    channel: string,
    stamp: string,
    text: string,
    authorized: () => boolean,
    formatted = false,
  ) {
    if (!channel.startsWith("D") || !authorized()) return false;
    const result = await this.webClient.chat.update({
      channel,
      ts: stamp,
      text: formatted ? text : formatChat(text, "slack"),
      blocks: [],
    });
    return result.ok === true;
  }
  async ephemeral(
    channel: string,
    user: string,
    text: string,
    authorized: () => boolean,
    thread?: string,
    formatted = false,
    identity?: SlackIdentity,
  ) {
    if (!(await this.channelPrivate(channel))) return;
    if (!authorized()) return;
    const payload = {
      channel,
      user,
      text: formatted ? text : formatChat(text, "slack"),
      ...(thread ? { thread_ts: thread } : {}),
    };
    await this.sendWithIdentity(
      (author) => this.webClient.chat.postEphemeral({ ...payload, ...authorship(author) }),
      authorized,
      identity,
    );
  }
}

export const createSocket = (tokens: Tokens): Transport => new SlackSocket(tokens);
