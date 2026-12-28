import { expect, test } from "bun:test";
import { executeChatControl, parseChatControl } from "../src/index.ts";

test("chat controls use network channel references and preserve natural prompts", () => {
  const bind = { action: "bind", channel: null, target: null, mode: null } as const;
  for (const [network, channel] of [
    ["slack", "<#C11|eng>"],
    ["discord", "<#222>"],
    ["telegram", "-222"],
  ] as const) {
    const group = { dm: false, addressed: true, network };
    const dm = { dm: true, addressed: false, network };
    for (const prefix of ["", "/tomo "]) {
      expect(parseChatControl(prefix + "Bind", group)).toEqual(bind);
      for (const mode of ["status", "share"] as const) {
        expect(parseChatControl(prefix + "bind " + mode.toUpperCase(), group)).toEqual({
          ...bind,
          mode,
        });
        expect(parseChatControl(prefix + "bind status " + mode, group)).toEqual({
          ...bind,
          target: "status",
          mode,
        });
        expect(parseChatControl(prefix + "bind " + channel + " @Engineering " + mode, dm)).toEqual({
          ...bind,
          channel,
          target: "@Engineering",
          mode,
        });
      }
      expect(parseChatControl(prefix + "unbind " + channel, dm)).toEqual({
        action: "unbind",
        channel,
      });
      expect(parseChatControl(prefix + "channels", dm)).toEqual({ action: "channels" });
    }
    for (const action of ["bind", "unbind", "channels"]) {
      expect(parseChatControl("/" + action, group)).toBeNull();
      expect(parseChatControl("/" + action + " " + channel, dm)).toBeNull();
    }
    for (const text of ["bind the handler", "bind the event listener", "unbind the socket"]) {
      expect(parseChatControl(text, group)).toBeNull();
      expect(parseChatControl(text, dm)).toBeNull();
      expect(parseChatControl("/tomo " + text, group)?.action).toBe("usage");
    }
    for (const text of ["max: channels", "max: bind " + channel + " max", "max: unbind " + channel])
      expect(parseChatControl(text, dm)).toBeNull();
    expect(parseChatControl("bind", { ...group, addressed: false })).toBeNull();
    expect(parseChatControl("bind", dm)?.action).toBe("usage");
    expect(parseChatControl("bind " + channel + " max wrong", dm)?.action).toBe("usage");
  }
});

const noMutation = async () => {
  throw new Error("Unexpected execution");
};

test("execution refuses Telegram sharing and damaged bindings before opening a mutation", async () => {
  const pairing = { id: "pairing", owner: "777" } as Parameters<typeof executeChatControl>[1];
  const store = {
    network: "telegram",
    damagedPairing: () => false,
    paired: () => pairing,
    binding: () => ({ channel: "C-222", target: "CORRUPT!", share: 1, revision: "broken" }),
  } as unknown as Parameters<typeof executeChatControl>[0];
  const bind = { action: "bind", channel: null, target: null, mode: "share" } as const;
  expect(await executeChatControl(store, pairing, "C-222", bind, noMutation)).toBe(
    "Telegram groups support status-only bindings.",
  );
  expect(
    await executeChatControl(
      store,
      pairing,
      "C-222",
      { action: "unbind", channel: null },
      noMutation,
    ),
  ).toBe("Repair this channel's unreadable binding locally.");
});

test("Activity is reserved only behind /tomo across networks and mentions", () => {
  for (const network of ["slack", "discord", "telegram"] as const) {
    const options = { dm: false, addressed: false, network, bot: "123", username: "my_bot" };
    expect(parseChatControl("/tomo activity", options)).toEqual({ action: "activity" });
    expect(parseChatControl("<@123> /tomo activity extra", options)).toEqual({
      action: "usage",
      text: "Use /tomo activity.",
    });
    expect(parseChatControl("/activity", options)).toBeNull();
    expect(parseChatControl("activity", { ...options, dm: true })).toBeNull();
    expect(parseChatControl("/tomo@my_bot activity", options)).toEqual(
      network === "telegram" ? { action: "activity" } : null,
    );
    expect(parseChatControl("/tomo@other activity", options)).toBeNull();
  }
});
