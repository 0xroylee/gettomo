import { SlackAdapter } from "@chat-adapter/slack";
import { ConsoleLogger } from "chat";

export interface Tokens {
  botToken: string;
  appToken: string;
}
export interface Transport {
  identity(): Promise<{ team: string; bot: string }>;
  verifyApp(token: string): Promise<void>;
  channel(name: string): Promise<string | null>;
  listen(receive: (body: Record<string, unknown>) => void): Promise<void>;
  post(channel: string, text: string, authorized: () => boolean, thread?: string): Promise<void>;
  disconnect(): Promise<void>;
}

// Keep Slack's envelope until the owner, workspace and Slack Connect checks
// pass. The generic Chat message path acknowledges before durable ingestion.
export class SlackSocket extends SlackAdapter implements Transport {
  private receive?: (body: Record<string, unknown>) => void;
  constructor(tokens: Tokens) {
    super({
      appToken: tokens.appToken,
      botToken: tokens.botToken,
      mode: "socket",
      apiUrl: "https://slack.com/api/",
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
  }
  async channel(name: string) {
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
          (item.id === name || "#" + item.name === name) &&
          item.is_member &&
          !item.is_ext_shared &&
          !item.is_shared
        )
          return item.id;
      }
      cursor = page.response_metadata?.next_cursor ?? "";
    } while (cursor);
    return null;
  }
  async listen(receive: (body: Record<string, unknown>) => void) {
    this.receive = receive;
    await this.startSocketMode();
  }
  protected override async routeSocketEvent(
    body: Record<string, unknown>,
    type: string,
    ack: () => Promise<void>,
  ) {
    if (type === "events_api") this.receive?.(body);
    await ack();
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
