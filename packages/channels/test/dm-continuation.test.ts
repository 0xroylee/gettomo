import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { Ledger } from "@gettomo/core";
import { drain, enqueue } from "../src/bridge.ts";
import { parseFreshDm } from "../src/commands.ts";
import { openStore, type Message, type Pairing } from "../src/state.ts";

const readOnlyEmptyExecute = <A, E>(effect: Effect.Effect<A, E, never>) =>
  Effect.runPromise(
    (effect as Effect.Effect<A, E, Ledger>).pipe(
      Effect.provide(
        Layer.succeed(Ledger, {
          requestEvidence: () => Effect.succeed({ tasks: [], receipts: [] }),
        } as never),
      ),
    ),
  );

function withStore(
  network: "telegram" | "discord",
  fn: (ctx: {
    store: ReturnType<typeof openStore>;
    primary: Pairing;
    friend?: Pairing | undefined;
    all: (channel: string, pairingId?: string) => Message[];
  }) => void | Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), `gettomo-dm-continue-${network}-`));
  const store = openStore(join(dir, `${network}.db`), network);
  try {
    const primaryId = "00000000-0000-4000-8000-000000000001";
    const friendId = "00000000-0000-4000-8000-000000000002";
    const botToken = network === "discord" ? "discord-bot-token" : "100:telegram-bot-token";
    store.db.run(
      "INSERT INTO pairing(singleton,id,team,bot,owner,appToken,botToken,dm,notify,heartbeat,problem,approvals,suggestions,briefing,lastBriefing) VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [primaryId, "100", "100", "777", "", botToken, "max", null, 0, null, 0, 0, null, null],
    );
    if (network === "discord") {
      store.rememberDiscordIdentity(primaryId, "100", "777");
      store.db.run(
        "INSERT INTO identities(bot,id,pairing,friend,botToken,heartbeat,problem) VALUES(?,?,?,?,?,?,?)",
        ["200", friendId, primaryId, "luna", "luna-bot-token", 0, null],
      );
      store.rememberDiscordIdentity(friendId, "200", "777", primaryId, "luna");
    }
    const primary = store.current()!;
    const friend = network === "discord" ? store.friends(primary)[0] : undefined;
    const all = (channel: string, pairingId = primary.id) =>
      store.db
        .query<Message, [string, string]>(
          "SELECT * FROM messages WHERE pairing=? AND channel=? ORDER BY id",
        )
        .all(pairingId, channel);
    return Promise.resolve(fn({ store, primary, friend, all })).finally(() => {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } catch (error) {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

describe("parseFreshDm", () => {
  test("recognizes explicit fresh-session commands and leaves ordinary prompts untouched", () => {
    expect(parseFreshDm("/new")).toEqual({ prompt: "" });
    expect(parseFreshDm("/new investigate auth")).toEqual({ prompt: "investigate auth" });
    expect(parseFreshDm("/tomo new")).toEqual({ prompt: "" });
    expect(parseFreshDm("/tomo new max: check tests")).toEqual({ prompt: "max: check tests" });
    expect(parseFreshDm("new: check login")).toEqual({ prompt: "check login" });
    expect(parseFreshDm("NEW:   check login  ")).toEqual({ prompt: "check login" });
    expect(parseFreshDm("new:")).toEqual({ prompt: "" });
    expect(parseFreshDm("new version broke tests")).toBeNull();
    expect(parseFreshDm("check the new: feature")).toBeNull();
    expect(parseFreshDm("newer: something")).toBeNull();
  });
});

for (const network of ["telegram", "discord"] as const) {
  test(`${network} DM continues the current conversation, honors /new and new:, and preserves control commands`, async () => {
    await withStore(network, async ({ store, primary, all }) => {
      const dm = "D777";
      const discordIngress =
        network === "discord" ? { guild: "", thread: false, verifiedDM: "777" } : undefined;
      const send = (stamp: string, text: string) =>
        enqueue(store, primary, dm, stamp, stamp, text, false, discordIngress);

      expect(send("100", "first turn")).toBe(true);
      store.db.run("UPDATE messages SET state='done',task=1 WHERE stamp='100'");

      // Standalone inspection commands do not reset the active DM conversation.
      expect(send("101", "briefing")).toBe(true);
      store.db.run("UPDATE messages SET state='info',prompt='' WHERE stamp='101'");

      // Normal unquoted follow-up continues the first conversation.
      expect(send("102", "second turn")).toBe(true);
      const afterSecond = all(dm);
      const first = afterSecond[0]!;
      const briefing = afterSecond[1]!;
      const second = afterSecond[2]!;
      expect(briefing.previous).toBeNull();
      expect(briefing.root).toBe("101");
      expect(briefing.command).toBe("briefing");
      expect(second.root).toBe("100");
      expect(second.previous).toBe(first.id);
      expect(second.target).toBe("max");
      if (network === "discord") {
        expect(second.discord_via).toBe("dm-continue");
        expect(store.discordRoute(primary, second).state).toBe("active");
      }
      store.db.run("UPDATE messages SET state='done',task=2 WHERE stamp='102'");

      // Explicit target override starts a standalone conversation and becomes the new active one.
      expect(send("103", "luna: check styles")).toBe(true);
      const third = all(dm).at(-1)!;
      expect(third.root).toBe("103");
      expect(third.previous).toBeNull();
      expect(third.command).toBe("address");
      expect(third.target).toBe("luna");
      store.db.run("UPDATE messages SET command=NULL,state='done',task=3 WHERE stamp='103'");
      if (network === "discord") store.rememberDiscordIntent(third.id, true);

      // Next normal DM continues Luna's conversation.
      expect(send("104", "also check dark mode")).toBe(true);
      const fourth = all(dm).at(-1)!;
      expect(fourth.root).toBe("103");
      expect(fourth.previous).toBe(third.id);
      expect(fourth.target).toBe("luna");
      store.db.run("UPDATE messages SET state='done',task=4 WHERE stamp='104'");

      // Explicit new: starts a fresh session with the default DM target.
      expect(send("105", "new: start over")).toBe(true);
      const fifth = all(dm).at(-1)!;
      expect(fifth.root).toBe("105");
      expect(fifth.previous).toBeNull();
      expect(fifth.target).toBe("max");
      expect(fifth.prompt).toBe("start over");
      store.db.run("UPDATE messages SET state='done',task=5 WHERE stamp='105'");

      // Bare /new resets the DM conversation so the next normal message starts fresh.
      expect(send("106", "/new")).toBe(true);
      const reset = all(dm).at(-1)!;
      expect(reset.root).toBe("106");
      expect(reset.previous).toBeNull();
      expect(reset.command).toBe("new");
      const posted: string[] = [];
      await drain(
        store,
        primary,
        {
          post: async (_channel, text) => {
            posted.push(text);
            return { channel: dm, stamp: "900" };
          },
        },
        readOnlyEmptyExecute as never,
        network === "discord"
          ? { call: async () => ({}), dmChannel: async () => "777" }
          : undefined,
      );
      expect(posted[0]).toContain("Started a new conversation");
      expect(send("107", "fresh after reset")).toBe(true);
      const seventh = all(dm).at(-1)!;
      expect(seventh.root).toBe("107");
      expect(seventh.previous).toBeNull();
      expect(seventh.target).toBe("max");
    });
  });

  test(`${network} DM fails safely on stopped or blocked turns instead of silently forking`, async () => {
    await withStore(network, async ({ store, primary, all }) => {
      const dm = "D777";
      const discordIngress =
        network === "discord" ? { guild: "", thread: false, verifiedDM: "777" } : undefined;
      const send = (stamp: string, text: string) =>
        enqueue(store, primary, dm, stamp, stamp, text, false, discordIngress);

      // Blocked turn with a recorded task blocks follow-ups instead of silently forking.
      expect(send("200", "initial turn")).toBe(true);
      store.db.run("UPDATE messages SET state='blocked',task=1,prompt='' WHERE stamp='200'");
      expect(send("201", "follow up after failure")).toBe(true);
      const afterBlocked = all(dm).at(-1)!;
      expect(afterBlocked.root).toBe("200");
      expect(afterBlocked.previous).toBe(all(dm)[0]!.id);
      const blockedReplies: string[] = [];
      await drain(
        store,
        primary,
        {
          post: async (_channel, text) => {
            blockedReplies.push(text);
            return { channel: dm, stamp: "901" };
          },
        },
        readOnlyEmptyExecute as never,
        network === "discord"
          ? { call: async () => ({}), dmChannel: async () => "777" }
          : undefined,
      );
      expect(blockedReplies[0]).toContain("Previous turn blocked");
      expect(blockedReplies[0]).toContain("/new");

      // Stopped turn also fails safely without forking.
      expect(send("202", "new: second session")).toBe(true);
      store.db.run("UPDATE messages SET state='stopped',task=2,prompt='' WHERE stamp='202'");
      expect(send("203", "follow up after stop")).toBe(true);
      const afterStop = all(dm).at(-1)!;
      expect(afterStop.root).toBe("202");
      const stoppedReplies: string[] = [];
      await drain(
        store,
        primary,
        {
          post: async (_channel, text) => {
            stoppedReplies.push(text);
            return { channel: dm, stamp: "902" };
          },
        },
        readOnlyEmptyExecute as never,
        network === "discord"
          ? { call: async () => ({}), dmChannel: async () => "777" }
          : undefined,
      );
      expect(stoppedReplies[0]).toContain("Previous turn was stopped");
      expect(stoppedReplies[0]).toContain("/new");

      // Damaged turn refuses silently instead of starting a new session.
      expect(send("204", "new: third session")).toBe(true);
      store.db.run("UPDATE messages SET state='damaged',prompt='' WHERE stamp='204'");
      expect(send("205", "follow up after damage")).toBeUndefined();
    });
  });
}

test("Discord dedicated Friend bot DM continues its own conversation and rejects tampered dm-continue routes", async () => {
  await withStore("discord", async ({ store, primary, friend, all }) => {
    const dm = "D777";
    const ingress = { guild: "", thread: false, verifiedDM: "777" };
    expect(enqueue(store, friend!, dm, "300", "300", "hello luna", false, ingress)).toBe(true);
    store.db.run("UPDATE messages SET state='done',task=10 WHERE stamp='300'");
    expect(enqueue(store, friend!, dm, "301", "301", "follow up luna", false, ingress)).toBe(true);
    const rows = all(dm, friend!.id);
    expect(rows[1]?.root).toBe("300");
    expect(rows[1]?.previous).toBe(rows[0]!.id);
    expect(rows[1]?.discord_via).toBe("dm-continue");
    expect(store.discordRoute(friend!, rows[1]!).state).toBe("active");

    // Bare /new works on a dedicated Friend bot and resets its DM conversation.
    expect(enqueue(store, friend!, dm, "302", "302", "/new", false, ingress)).toBe(true);
    expect(store.discordRoute(friend!, all(dm, friend!.id)[2]!).state).toBe("active");
    expect(enqueue(store, friend!, dm, "303", "303", "fresh luna", false, ingress)).toBe(true);
    expect(all(dm, friend!.id)[3]?.root).toBe("303");
    expect(all(dm, friend!.id)[3]?.previous).toBeNull();

    // Primary bot damaged suggestions still blocks unaddressed DM continuation, while Friend bot is unaffected.
    store.db.exec("PRAGMA ignore_check_constraints=ON; UPDATE pairing SET suggestions=2");
    expect(
      enqueue(store, primary, dm, "400", "400", "blocked primary", false, ingress),
    ).toBeUndefined();
    expect(enqueue(store, friend!, dm, "304", "304", "still continues luna", false, ingress)).toBe(
      true,
    );

    // Forging discord_via='dm-continue' in a guild channel is rejected as damaged.
    store.db.exec("UPDATE pairing SET suggestions=0");
    store.db.run("INSERT INTO bindings(channel,target,share,revision,activity) VALUES(?,?,?,?,?)", [
      "C555",
      "max",
      0,
      "00000000-0000-4000-8000-000000000003",
      "detailed",
    ]);
    expect(
      enqueue(store, primary, "C555", "500", "500", "guild first", true, {
        guild: "999",
        thread: false,
      }),
    ).toBe(true);
    const firstGuild = all("C555")[0]!;
    store.db.run(
      `INSERT INTO messages(id,pairing,channel,stamp,root,target,revision,prompt,previous,command,anchor,discord_thread,discord_via,discord_ref,discord_dm,discord_chat,discord_guild)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        store.nextDiscordMessageId(),
        primary.id,
        "C555",
        "501",
        "500",
        "max",
        "00000000-0000-4000-8000-000000000003",
        "forged guild continue",
        firstGuild.id,
        null,
        null,
        0,
        "dm-continue",
        null,
        null,
        null,
        "999",
      ],
    );
    const forged = all("C555")[1]!;
    store.rememberDiscordIntent(forged.id);
    expect(store.discordRoute(primary, forged).state).toBe("damaged");
  });
});
