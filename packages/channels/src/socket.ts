import { SlackAdapter } from "@chat-adapter/slack";
import { ConsoleLogger } from "chat";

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
export interface Transport {
  identity(): Promise<{ team: string; bot: string }>;
  verifyApp(token: string): Promise<void>;
  channel(name: string): Promise<string | null>;
  listen(
    receive: (body: Record<string, unknown>) => void,
    action: (body: Record<string, unknown>) => void,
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
  ): Promise<void>;
  disconnect(): Promise<void>;
}

// Keep Slack's envelope until the owner, workspace and Slack Connect checks
// pass. The generic Chat message path acknowledges before durable ingestion.
export class SlackSocket extends SlackAdapter implements Transport {
  private receive?: (body: Record<string, unknown>) => void;
  private action?: (body: Record<string, unknown>) => void;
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
    // Passing token as a method argument also serializes it in the form body.
    // Slack accepts the app token in the Authorization header only.
    const response = await this.withBotToken(token, () => this.webClient.apps.connections.open({}));
    if (!response.ok || typeof response["url"] !== "string")
      throw new Error("Expected Socket Mode URL");
    const apiOrigin = new URL(this.slackApiUrl ?? slackApiUrl);
    const socketUrl = new URL(response["url"]);
    const slackHost =
      socketUrl.hostname === "slack.com" || socketUrl.hostname.endsWith(".slack.com");
    const loopback = apiOrigin.protocol === "http:" && apiOrigin.hostname === "127.0.0.1";
    const valid = loopback
      ? ["ws:", "wss:"].includes(socketUrl.protocol) &&
        (socketUrl.hostname === "127.0.0.1" || slackHost)
      : socketUrl.protocol === "wss:" && slackHost;
    if (!valid) throw new Error("Expected Slack Socket Mode URL");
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
  ) {
    this.receive = receive;
    this.action = action;
    await this.startSocketMode();
  }
  protected override async routeSocketEvent(
    body: Record<string, unknown>,
    type: string,
    ack: () => Promise<void>,
  ) {
    if (type === "events_api") this.receive?.(body);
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
  async post(channel: string, text: string, authorized: () => boolean, thread?: string) {
    if (!channel.startsWith("D")) {
      const { channel: info } = await this.webClient.conversations.info({ channel });
      if (!info?.is_member || info.is_archived || info.is_shared || info.is_ext_shared)
        throw new Error("Channel no longer private to workspace");
    }
    // The owner may have revoked sharing while Slack checked membership.
    if (!authorized()) return;
    const { postMessage: send } = this.webClient.chat;
    await send({
      channel,
      ...(thread ? { thread_ts: thread } : {}),
      text: text
        .slice(0, 3500)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
      mrkdwn: false,
      parse: "none",
      unfurl_links: false,
      unfurl_media: false,
    });
  }
}

export const createSocket = (tokens: Tokens): Transport => new SlackSocket(tokens);
