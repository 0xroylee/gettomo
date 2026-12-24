import { describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import { SlackSocket, type SlackIdentity } from "../src/index.ts";

class LoopbackSlack extends SlackSocket {
  protected override readonly slackApiUrl: string;
  protected override readonly webClientOptions = {
    timeout: 200,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  };

  constructor(slackApiUrl: string) {
    super({ botToken: "xoxb-fake", appToken: "xapp-fake" });
    this.slackApiUrl = slackApiUrl;
  }
}

const iconUrl = "https://cdn.example.com/max.png";
const image = { username: "Max", iconUrl } satisfies SlackIdentity;
const emoji = { username: "Alex", iconEmoji: ":compass:" } satisfies SlackIdentity;
// @ts-expect-error A Slack identity may carry exactly one icon.
const bothIcons: SlackIdentity = { username: "Alex", iconUrl, iconEmoji: ":compass:" };
const platformError = (error: string, needed?: string) => () =>
  Response.json({ ok: false, error, needed });
const missing = (needed?: string) => platformError("missing_scope", needed);

const setup = async (method: "postMessage" | "postEphemeral") => {
  const requests: Record<string, string>[] = [];
  const responses: ((
    socket: IncomingMessage["socket"],
  ) => Response | Promise<Response | undefined> | undefined)[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/chat." + method) {
      res.writeHead(404).end();
      return;
    }
    req.setEncoding("utf8");
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(
      text.startsWith("{") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text)),
    );
    const respond = responses.shift();
    const response = respond
      ? await respond(req.socket)
      : Response.json({ ok: true, channel: "D11", ts: "900.1", message_ts: "900.1" });
    if (response) {
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(await response.text());
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address");
  const socket = new LoopbackSlack("http://127.0.0.1:" + address.port + "/");
  return {
    requests,
    responses,
    send(identity?: SlackIdentity, authorized = () => true) {
      return method === "postMessage"
        ? socket.post("D11", "Message", authorized, "800.1", undefined, false, identity)
        : socket.ephemeral("D11", "U1", "Message", authorized, "800.1", false, identity);
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
};

const plain = (payload: Record<string, string> | undefined) => {
  expect(payload).toBeDefined();
  for (const field of ["username", "icon_url", "icon_emoji", "as_user"])
    expect(payload).not.toHaveProperty(field);
};

for (const method of ["postMessage", "postEphemeral"] as const) {
  describe(method, () => {
    test("sends either icon with the name and keeps system posts plain", async () => {
      const api = await setup(method);
      try {
        const result = await api.send(image);
        expect(result).toEqual(
          method === "postMessage" ? { channel: "D11", stamp: "900.1" } : undefined,
        );
        await api.send(emoji);
        await api.send();
        const [first, second, third] = api.requests;
        expect(first).toMatchObject({ username: "Max", icon_url: iconUrl, thread_ts: "800.1" });
        expect(first).not.toHaveProperty("icon_emoji");
        expect(second).toMatchObject({ username: "Alex", icon_emoji: ":compass:" });
        expect(second).not.toHaveProperty("icon_url");
        expect(first).not.toHaveProperty("as_user");
        expect(second).not.toHaveProperty("as_user");
        plain(third);
        await api.send(bothIcons);
        expect(api.requests[3]).toMatchObject({ username: "Alex", icon_url: iconUrl });
        expect(api.requests[3]).not.toHaveProperty("icon_emoji");
      } finally {
        api.close();
      }
    });

    test.each(["chat:write, chat:write.customize ", undefined, ""])(
      "retries plain and caches missing customization when needed is %j",
      async (needed) => {
        const api = await setup(method);
        try {
          api.responses.push(missing(needed));
          const result = await api.send(image);
          expect(result).toEqual(
            method === "postMessage" ? { channel: "D11", stamp: "900.1" } : undefined,
          );
          await api.send(emoji);
          expect(api.requests).toHaveLength(3);
          expect(api.requests[0]).toMatchObject({ username: "Max", icon_url: iconUrl });
          plain(api.requests[1]);
          plain(api.requests[2]);
        } finally {
          api.close();
        }
      },
    );

    test.each(["chat:write.customize", undefined])(
      "checks authorization again before retrying missing_scope with needed %j",
      async (needed) => {
        const api = await setup(method);
        try {
          let authorized = true;
          api.responses.push(() => {
            authorized = false;
            return missing(needed)();
          });
          expect(await api.send(image, () => authorized)).toBeUndefined();
          expect(api.requests).toHaveLength(1);
          await api.send(emoji);
          expect(api.requests).toHaveLength(2);
          if (needed) plain(api.requests[1]);
          else expect(api.requests[1]).toMatchObject({ icon_emoji: ":compass:" });
        } finally {
          api.close();
        }
      },
    );

    test.each(["chat:write.customize", undefined])(
      "never attempts a third send and handles a failed plain retry with needed %j",
      async (needed) => {
        const api = await setup(method);
        try {
          api.responses.push(missing(needed), platformError("channel_not_found"));
          await expect(api.send(image)).rejects.toThrow("channel_not_found");
          expect(api.requests).toHaveLength(2);
          plain(api.requests[1]);
          await api.send(emoji);
          expect(api.requests).toHaveLength(3);
          if (needed) plain(api.requests[2]);
          else expect(api.requests[2]).toMatchObject({ icon_emoji: ":compass:" });
        } finally {
          api.close();
        }
      },
    );

    test.each([
      ["base write scope", missing("chat:write")],
      ["internal error", platformError("internal_error")],
      ["channel not found", platformError("channel_not_found")],
      ["HTTP 500", () => new Response(null, { status: 500 })],
      ["rate limit", () => new Response(null, { status: 429, headers: { "Retry-After": "1" } })],
    ] as const)("does not retry or cache a %s failure", async (_name, error) => {
      const api = await setup(method);
      try {
        api.responses.push(error);
        await expect(api.send(image)).rejects.toThrow();
        expect(api.requests).toHaveLength(1);
        await api.send(emoji);
        expect(api.requests).toHaveLength(2);
        expect(api.requests[1]).toMatchObject({ username: "Alex", icon_emoji: ":compass:" });
      } finally {
        api.close();
      }
    });

    test.each(["timeout", "connection reset"])("does not retry or cache a %s", async (fault) => {
      const api = await setup(method);
      const stalled = Promise.withResolvers<undefined>();
      try {
        api.responses.push((socket) => {
          if (fault === "timeout") return stalled.promise;
          socket.destroy();
          return undefined;
        });
        await expect(api.send(image)).rejects.toMatchObject({ code: "slack_webapi_request_error" });
        expect(api.requests).toHaveLength(1);
        expect(api.requests[0]).toMatchObject({ username: "Max", icon_url: iconUrl });
        await api.send(emoji);
        expect(api.requests).toHaveLength(2);
        expect(api.requests[1]).toMatchObject({ username: "Alex", icon_emoji: ":compass:" });
      } finally {
        stalled.resolve(undefined);
        api.close();
      }
    });
  });
}
