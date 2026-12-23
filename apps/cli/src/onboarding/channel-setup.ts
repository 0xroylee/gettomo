import { readSetupTeam } from "./team-state.ts";
import {
  configureChannel,
  createSlackAppFromManifest,
  discoverPairedChannels,
  inspectTelegramUpdates,
  isSlackConfigToken,
  listDiscordChannels,
  listSlackChannels,
  pairingTokensDiffer,
  sendWelcomeDm,
  setChannelDmDefault,
  SLACK_APP_MANIFEST_YAML,
  SLACK_APPS_URL,
  slackManifestCreateUrl,
  verifyDiscordCredentials,
  verifySlackCredentials,
  verifyTelegramCredentials,
  WELCOME_DM,
} from "@gettomo/channels";
import { FriendsError } from "@gettomo/core";
import { coordinator, type Execute } from "@gettomo/daemon";
import type { Parsed } from "../args.ts";
import { UsageError } from "../args.ts";
import type { CliIo } from "../cli.ts";
import type { Choice, PromptDriver } from "./prompts.ts";
import { heading, inline, paint, summary } from "./theme.ts";

export const networks = ["slack", "discord", "telegram"] as const;
export type Network = (typeof networks)[number];
export const networkLabels = { slack: "Slack", discord: "Discord", telegram: "Telegram" };
export const nonInteractiveSetup = (parsed: Parsed, io: CliIo) => {
  const nonInteractive = parsed.booleans.has("non-interactive") || parsed.booleans.has("yes");
  if (parsed.booleans.has("json") && !nonInteractive)
    throw new UsageError("--json requires --non-interactive or --yes");
  if (!nonInteractive && !io.isTTY && !io.prompts)
    throw new UsageError(
      "Interactive setup requires a TTY. Re-run in a terminal or pass --yes / --non-interactive.",
    );
  return nonInteractive;
};

export async function runSetupDaemon(
  daemonCommand: "status" | "start",
  io: CliIo,
  execute: Execute,
): Promise<{ running: boolean; pid: number | null }> {
  const info = await execute(
    coordinator(
      {
        args: [daemonCommand],
        entry: io.entry,
        env: {
          ...io.env,
          GETTOMO_RUNTIME: undefined,
          FRIENDS_RUNTIME: undefined,
          GETTOMO_PASEO_URL: undefined,
          FRIENDS_PASEO_URL: undefined,
          GETTOMO_HERDR_SESSION: undefined,
          FRIENDS_HERDR_SESSION: undefined,
        },
        reset: async () => {},
      },
      execute,
    ),
  );
  if (!("running" in info) || !("pid" in info))
    throw new FriendsError({ code: "failed", message: "Unexpected daemon status." });
  return info as { running: boolean; pid: number | null };
}

export async function channelStatus(network: Network, execute: Execute, env: CliIo["env"]) {
  const status = await channelSettings(network, execute)(["status"], { inspect: true, env });
  if (
    status.damagedPairing ||
    status.damaged > 0 ||
    status.damagedBindings.length ||
    status.damagedItems?.length ||
    status.damagedReplies?.length ||
    status.damagedPreferences.length ||
    status.damagedThreads ||
    status.friends?.some(
      (friend) => friend.problem === "Unreadable Friend pairing. Repair discord.db.",
    )
  ) {
    throw new FriendsError({
      code: "blocked",
      message: "Unreadable " + network + " state. Repair " + network + ".db.",
    });
  }
  return status;
}

const channelSettings =
  (network: Network, execute: Execute) =>
  (
    args: readonly string[],
    options?: {
      owner?: string;
      inspect?: boolean;
      dm?: string | undefined;
      env?: CliIo["env"];
      replace?: { owner: string; bot: string } | undefined;
    },
  ) =>
    execute(
      configureChannel(
        {
          network,
          args,
          owner: undefined,
          dm: undefined,
          env: {},
          share: false,
          friend: undefined,
          activity: undefined,
          ...options,
        },
        execute,
      ),
    );

export async function setupChannel(
  network: Network,
  parsed: Parsed,
  io: CliIo,
  execute: Execute,
  prompts?: PromptDriver,
  nested = false,
) {
  const bindPattern =
    network === "slack"
      ? /^(?:#[^\s:=]+|[CG][A-Z0-9]+)$/
      : network === "discord"
        ? /^[1-9]\d{0,19}$/
        : /^-[1-9]\d{0,18}$/;
  const bindings = (parsed.lists.get("bind") ?? []).map((binding) => {
    const [channel, target, ...extra] = binding.split("=");
    if (
      !channel ||
      !bindPattern.test(channel) ||
      !target?.trim() ||
      binding.includes(":") ||
      extra.length
    )
      throw new UsageError("--bind requires <channel>=<target> using a status-only binding.");
    return { channel, target };
  });
  const configure = channelSettings(network, execute);
  let status = await channelStatus(network, execute, io.env);
  const team = await readSetupTeam(execute);
  const saved = status.configured ? status : null;
  let owner = parsed.values.get("owner");
  let dm = parsed.values.get("dm");
  const write = (message: string) => {
    if (prompts) io.write?.(message);
  };
  if (!nested) write(heading("GetTomo " + networkLabels[network] + " setup"));
  let replace = parsed.booleans.has("replace");
  if (saved && prompts) {
    replace =
      replace ||
      (await prompts.select("Existing bot pairing", [
        { label: "Keep existing bot pairing (update DM default / channel bindings)", value: false },
        { label: "Replace bot pairing", value: true },
      ]));
    if (
      replace &&
      !(await prompts.confirm("Replace the pairing and remove its channel bindings?", false, {
        destructive: true,
      }))
    )
      replace = false;
  } else if (
    saved &&
    !replace &&
    ((owner !== undefined && owner !== saved.owner) ||
      (await pairingTokensDiffer(network, io.env, execute)))
  ) {
    throw new FriendsError({
      code: "conflict",
      message: network + " is already paired. Pass --replace to replace the pairing.",
    });
  }

  const targets: Choice<string>[] = [
    ...team.groups.map(({ name }) => ({ label: "@" + name, value: "@" + name })),
    ...team.friends.map(({ name }) => ({ label: name, value: name })),
  ];
  const chooseDm = () =>
    prompts?.select("DM default", [
      ...(saved && !replace ? [{ label: "Keep current default", value: undefined }] : []),
      ...targets,
      { label: "None", value: "off" },
    ]);
  const updating = saved !== null && !replace;
  let inviteUrl: string | null = null;
  let warning: string | null = null;
  let welcomeDmSent = false;
  let telegramChats: { id: string; label: string }[] | undefined;
  const action = updating ? "updated" : saved ? "replaced" : "connected";
  if (updating) {
    dm ??= await chooseDm();
    if (dm !== undefined) status = await execute(setChannelDmDefault(network, dm, execute));
  } else {
    const ownerPattern = network === "slack" ? /^U[A-Z0-9]+$/ : /^[1-9]\d{0,19}$/;
    const ownerHint =
      network === "slack"
        ? "Enter a Slack member ID beginning with U."
        : "Enter a positive numeric user ID.";
    const verifyOwner = (id: string) => (ownerPattern.test(id) ? undefined : ownerHint);
    if (owner !== undefined && verifyOwner(owner)) throw new UsageError(ownerHint);
    if (!prompts && owner === undefined) throw new UsageError("--owner is required to pair a bot.");

    const openLink = async (url: string, question: string) => {
      write(inline(url) + "\n");
      if (await prompts?.confirm(question, true)) await io.openUrl?.(url);
    };
    const readToken = async (name: string, valid: (value: string) => boolean) => {
      const error = (value: string) => (valid(value) ? undefined : "Enter a valid " + name + ".");
      return prompts ? prompts.secret(name, { validate: error }) : (io.env[name] ?? "");
    };

    let appToken = "";
    let botToken: string;
    let botId: string;
    if (network === "slack") {
      if (prompts) {
        const hasExistingEnvTokens =
          Boolean(io.env["SLACK_APP_TOKEN"] && io.env["SLACK_BOT_TOKEN"]) &&
          !io.env["SLACK_CONFIG_TOKEN"];
        const methods: Choice<boolean>[] = [
          {
            label: "Auto-create GetTomo app from CLI (paste 1 Slack Config Token)",
            value: true,
          },
          {
            label: "Use existing app tokens or create manually in browser",
            value: false,
          },
        ];
        const autoCreate = await prompts.select(
          "Slack app setup",
          hasExistingEnvTokens ? methods.toReversed() : methods,
        );
        if (autoCreate) {
          await openLink(SLACK_APPS_URL, "Open Slack apps page to click 'Generate Token'?");
          write(
            "Scroll to 'Your App Configuration Tokens' → Generate Token → pick your workspace → Copy Token.\n",
          );
          const configToken = await readToken("SLACK_CONFIG_TOKEN", isSlackConfigToken);
          const created = await createSlackAppFromManifest(configToken);
          write(
            paint("lens", "✓") +
              "  Created Slack app " +
              inline(created.appId) +
              (created.appToken ? " and generated Socket Mode token" : "") +
              "\n",
          );
          if (!owner && created.ownerId) {
            owner = created.ownerId;
            write(paint("lens", "✓") + "  Detected Slack owner · " + inline(owner) + "\n");
          }
          await openLink(
            created.oauthSettingsUrl,
            "Open OAuth & Permissions to install the app and copy xoxb- token?",
          );
          write("Click 'Install to Workspace' → Allow → copy Bot User OAuth Token (xoxb-...).\n");
          appToken =
            created.appToken ?? (await readToken("SLACK_APP_TOKEN", (v) => /^xapp-.+/.test(v)));
          botToken = await readToken("SLACK_BOT_TOKEN", (v) => /^xoxb-.+/.test(v));
        } else {
          const copied = (await io.copyText?.(SLACK_APP_MANIFEST_YAML)) ?? false;
          write(
            copied
              ? "Copied the GetTomo Slack manifest YAML to your clipboard.\n"
              : "Copy this Slack app manifest YAML:\n\n" + SLACK_APP_MANIFEST_YAML + "\n",
          );
          await openLink(slackManifestCreateUrl(), "Open Slack app creation page in browser?");
          write(
            "In Slack: From a manifest → pick your workspace → YAML tab → paste the manifest → Create.\n" +
              "Then Basic Information → App-Level Tokens → create token with connections:write (xapp-...),\n" +
              "and OAuth & Permissions → Install to Workspace → copy Bot User OAuth Token (xoxb-...).\n",
          );
          appToken = await readToken("SLACK_APP_TOKEN", (v) => /^xapp-.+/.test(v));
          botToken = await readToken("SLACK_BOT_TOKEN", (v) => /^xoxb-.+/.test(v));
        }
      } else {
        appToken = io.env["SLACK_APP_TOKEN"] ?? "";
        botToken = io.env["SLACK_BOT_TOKEN"] ?? "";
      }
      botId = (await verifySlackCredentials({ appToken, botToken })).bot;
      if (!owner)
        write(
          "In Slack: click your profile picture → Profile → ⋮ → Copy member ID (starts with U).\n",
        );
    } else if (network === "discord") {
      write(
        "In Discord Developer Portal (https://discord.com/developers/applications): create an app → Bot → Reset/Copy Token.\n",
      );
      botToken = await readToken("DISCORD_BOT_TOKEN", (v) => /^[A-Za-z0-9_.-]+$/.test(v));
      const bot = await verifyDiscordCredentials(botToken);
      botId = bot.botId;
      inviteUrl = bot.inviteUrl;
      if (prompts) await openLink(inviteUrl, "Open Discord bot invite link in browser?");
      if (!owner)
        write(
          "In Discord: User Settings → Advanced → Developer Mode, then right-click your profile → Copy User ID.\n",
        );
    } else {
      write("Message @BotFather → /newbot to get a token.\n");
      botToken = await readToken("TELEGRAM_BOT_TOKEN", (v) => /^\d+:[A-Za-z0-9_-]+$/.test(v));
      const bot = await verifyTelegramCredentials(botToken);
      botId = bot.botId;
      if (prompts) {
        await openLink(bot.botUrl, "Open bot in Telegram / browser (press Start there first)?");
        let updates = await inspectTelegramUpdates(botToken);
        if (!owner)
          while (
            !updates.owners.length &&
            !updates.conflict &&
            (await prompts.select("Telegram owner discovery", [
              { label: "Check again after sending /start", value: true },
              { label: "Enter numeric ID manually", value: false },
            ]))
          )
            updates = await inspectTelegramUpdates(botToken);
        if (!owner && updates.owners.length)
          owner = await prompts.select("Telegram owner", [
            ...updates.owners.map(({ id, label }) => ({
              label: label + " (" + id + ")",
              value: id,
            })),
            { label: "Enter numeric ID manually", value: undefined },
          ]);
        if (!owner) write("Tip: press Start in @" + bot.username + " first.\n");
        telegramChats = updates.chats.map(({ id, title }) => ({ id, label: title }));
      }
    }
    owner ??= await prompts?.text("Owner ID", { validate: verifyOwner });
    if (!owner || verifyOwner(owner) || owner === botId)
      throw new UsageError("Choose a valid human owner ID.");
    status = await configure(["connect"], {
      owner,
      dm: dm === "off" ? undefined : dm,
      env: {
        ...io.env,
        [network.toUpperCase() + "_BOT_TOKEN"]: botToken,
        SLACK_APP_TOKEN: appToken,
      },
      replace: saved && replace ? { owner: saved.owner, bot: saved.bot } : undefined,
    });
    const welcome = await sendWelcomeDm(network, { botToken, appToken }, owner, WELCOME_DM);
    welcomeDmSent = welcome.sent;
    if (!welcome.sent) {
      warning = welcome.reason;
      if (prompts) write(paint("forge", warning) + "\n");
      else io.writeError?.(warning + "\n");
    }
    if (prompts && dm === undefined) {
      dm = await chooseDm();
      if (dm && dm !== "off") status = await execute(setChannelDmDefault(network, dm, execute));
    }
    if (prompts && network !== "telegram" && targets.length && !bindings.length) {
      const discover =
        network === "slack"
          ? async () =>
              (await listSlackChannels({ botToken, appToken })).map(({ id, name }) => ({
                id,
                label: "#" + name,
              }))
          : async () =>
              (await listDiscordChannels(botToken)).map(({ id, name, guildName }) => ({
                id,
                label: guildName + " / #" + name,
              }));
      await chooseBindings(prompts, write, targets, bindings, discover, network, bindPattern);
    }
  }

  if (prompts && targets.length && !bindings.length && (updating || network === "telegram")) {
    await chooseBindings(
      prompts,
      write,
      targets,
      bindings,
      () =>
        telegramChats ? Promise.resolve(telegramChats) : discoverPairedChannels(network, execute),
      network,
      bindPattern,
    );
  }
  for (const { channel, target } of bindings) status = await configure(["bind", channel, target]);

  let daemonLine = "gettomo daemon start";
  if (prompts && !nested) {
    let daemonStatus = await runSetupDaemon("status", io, execute);
    if (
      !daemonStatus.running &&
      (await prompts.confirm(
        "Start background daemon in " +
          io.cwd +
          " now so " +
          networkLabels[network] +
          " can reply?",
        true,
      ))
    ) {
      daemonStatus = await runSetupDaemon("start", io, execute);
    }
    if (daemonStatus.running) daemonLine = "Daemon: running (PID " + daemonStatus.pid + ")";
  }

  return {
    data: { network, action, welcomeDmSent, warning, inviteUrl, status },
    text:
      prompts && !nested
        ? summary([
            networkLabels[network] + " pairing " + action + ".",
            "gettomo " + network + " status",
            daemonLine,
          ])
        : networkLabels[network] + " pairing " + action + ".\n",
  };
}

async function chooseBindings(
  prompts: PromptDriver,
  write: (text: string) => void,
  targets: Choice<string>[],
  bindings: { channel: string; target: string }[],
  discover: () => Promise<{ id: string; label: string }[]>,
  network: Network,
  pattern: RegExp,
) {
  const channels = await discover();
  if (!channels.length) {
    const exampleTarget = targets[0]?.value ?? "@engineering";
    const hint =
      network === "slack"
        ? "Tip: invite the app to a channel later (/invite @GetTomo), then run: gettomo slack bind '#channel' " +
          exampleTarget
        : network === "discord"
          ? "Tip: after inviting the bot to a server, run 'gettomo discord setup' to pick channels."
          : "Tip: add the bot to a group and send a message there, then run 'gettomo telegram setup' to bind it.";
    write(hint + "\n");
    return;
  }
  const manual = "manual";
  const selected = await prompts.multiSelect("Channel bindings (status only)", [
    ...channels.map(({ id, label }) => ({ label, value: id })),
    { label: "Enter a channel ID" + (network === "slack" ? " or #channel" : ""), value: manual },
  ]);
  for (const id of selected) {
    const channel =
      id === manual
        ? await prompts.text("Channel", {
            validate: (value) => (pattern.test(value) ? undefined : "Enter a valid channel."),
          })
        : id;
    const target = await prompts.select(
      "Target for " + (channels.find((entry) => entry.id === id)?.label ?? channel),
      targets,
    );
    bindings.push({ channel, target });
  }
}
