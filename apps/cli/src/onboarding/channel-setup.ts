import { readSetupTeam } from "./team-state.ts";
import {
  configureChannel,
  createSlackAppFromManifest,
  discoverPairedChannels,
  generatePairingCode,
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
  waitForDiscordOwnerDm,
  waitForSlackOwnerDm,
} from "@gettomo/channels";
import { FriendsError } from "@gettomo/core";
import { canonicalCwd, coordinator, type Execute } from "@gettomo/daemon";
import type { Parsed } from "../args.ts";
import { UsageError } from "../args.ts";
import type { CliIo } from "../cli.ts";
import { SetupCancelledError, type Choice, type PromptDriver } from "./prompts.ts";
import {
  heading,
  inline,
  parseColorFlag,
  rail,
  railBlock,
  railLine,
  resolveTheme,
  stepLabel,
  summary,
  type Theme,
} from "./theme.ts";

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
): Promise<{
  running: boolean;
  pid: number | null;
  cwd?: string | null | undefined;
  switchedFrom?: string | null | undefined;
}> {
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
  return info as {
    running: boolean;
    pid: number | null;
    cwd?: string | null | undefined;
    switchedFrom?: string | null | undefined;
  };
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

const descriptionWidth = (char: string) => (char.codePointAt(0)! <= 0x7f ? 1 : 2);

function descriptionName(name: string): string {
  const characters = Array.from(inline(name));
  if (characters.reduce((columns, char) => columns + descriptionWidth(char), 0) <= 20)
    return characters.join("");
  let columns = 0;
  let abbreviated = "";
  for (const char of characters) {
    columns += descriptionWidth(char);
    if (columns > 17) break;
    abbreviated += char;
  }
  return abbreviated + "...";
}

type DmChoice = { kind: "keep" } | { kind: "auto" } | { kind: "target"; target: string };

export async function setupChannel(
  network: Network,
  parsed: Parsed,
  io: CliIo,
  execute: Execute,
  prompts?: PromptDriver,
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
  const dm = parsed.values.get("dm");
  const theme = resolveTheme({
    env: io.env,
    isTTY: io.stdoutTTY ?? io.isTTY ?? Boolean(prompts),
    flag: parseColorFlag(parsed.values.get("color")),
  });
  const write = (message: string) => {
    if (prompts) io.write?.(message);
  };
  const credentialsStep = stepLabel(1, 4, "Bot credentials");
  const ownerStep = stepLabel(2, 4, "Verify owner");
  const dmStep = stepLabel(3, 4, "DM default");
  const daemonStep = stepLabel(4, 4, "Background daemon");
  const settle = (label: string, display: string) =>
    write(`${theme.paint("lens", "✓")}  ${label} · ${inline(display)}\n${rail(theme)}\n`);
  write(heading("GetTomo " + networkLabels[network] + " setup", theme));
  const replaceRequested = parsed.booleans.has("replace");
  let replace = replaceRequested;
  if (saved && prompts) {
    const existingStep = stepLabel(1, 4, "Existing bot pairing");
    for (;;) {
      replace =
        replaceRequested ||
        (await prompts.select(existingStep, [
          {
            label: "Keep existing bot pairing",
            description: "Update the DM default and channel bindings.",
            value: false,
          },
          { label: "Replace bot pairing", value: true },
        ]));
      if (
        !replace ||
        (await prompts.confirm(existingStep, false, {
          destructive: true,
          description: "Replace bot credentials and owner, and remove channel bindings?",
        }))
      )
        break;
      if (replaceRequested) throw new SetupCancelledError();
    }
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
    prompts?.select<DmChoice>(
      dmStep,
      [
        ...(saved && !replace
          ? [
              {
                label: "Keep current default",
                description: saved.dm
                  ? "Currently routes plain DMs to " + descriptionName(saved.dm)
                  : "Currently uses automatic fallback",
                value: { kind: "keep" as const },
              },
            ]
          : []),
        ...team.groups.map(({ name }) => ({
          label: "@" + name,
          description: "Team leader coordinates teammates on plain DMs",
          value: { kind: "target" as const, target: "@" + name },
        })),
        ...team.friends.map(({ name }) => ({
          label: name,
          description: "Routes every plain DM straight to " + descriptionName(name),
          value: { kind: "target" as const, target: name },
        })),
        {
          label: "Automatic fallback",
          description: "Uses @engineering, your sole team or teammate, else asks who to use",
          value: { kind: "auto" as const },
        },
      ],
      { description: "Who handles plain 1-on-1 DMs without a name: prefix. Change via --dm." },
    );
  const saveDm = (choice: Exclude<DmChoice, { kind: "keep" }>) =>
    execute(
      setChannelDmDefault(
        network,
        choice.kind === "auto" ? null : { target: choice.target },
        execute,
      ),
    );
  const updating = saved !== null && !replace;
  let inviteUrl: string | null = null;
  let warning: string | null = null;
  let welcomeDmSent = false;
  let telegramChats: { id: string; label: string }[] | undefined;
  const action = updating ? "updated" : saved ? "replaced" : "connected";
  if (updating) {
    settle(ownerStep, saved.owner);
    if (dm === undefined) {
      const choice = await chooseDm();
      if (choice && choice.kind !== "keep") status = await saveDm(choice);
    } else {
      status = await execute(setChannelDmDefault(network, dm, execute));
      settle(dmStep, dm === "off" ? "Automatic fallback" : dm);
    }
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
      write(railLine(theme, theme.paint("dim", inline(url))) + "\n");
      if (await prompts?.confirm(question, true)) await io.openUrl?.(url);
    };
    const readToken = async (
      name: string,
      description: string,
      valid: (value: string) => boolean,
    ) => {
      const error = (value: string) => (valid(value) ? undefined : "Enter a valid " + name + ".");
      return prompts
        ? prompts.secret(name, { label: credentialsStep, description, validate: error })
        : (io.env[name] ?? "");
    };

    let appToken = "";
    let botToken: string;
    let botId: string;
    let botDisplayName = "GetTomo";
    let slackTeam = "";
    if (network === "slack") {
      if (prompts) {
        const methods = {
          browser: {
            label: "Create a new Slack app in browser",
            description: "Copies manifest YAML to clipboard and opens Slack app setup",
            value: "browser",
          },
          existing: {
            label: "I already have a Slack app",
            description: "Paste xapp- and xoxb- tokens without touching your clipboard",
            value: "existing",
          },
          "config-token": {
            label: "Auto-create via Slack Config Token",
            description: "CLI creates the Slack app for you from 1 config token",
            value: "config-token",
          },
        } as const;
        const order: (keyof typeof methods)[] =
          io.env["SLACK_CONFIG_TOKEN"] && !replace
            ? ["config-token", "browser", "existing"]
            : replace || io.env["SLACK_APP_TOKEN"] || io.env["SLACK_BOT_TOKEN"]
              ? ["existing", "browser", "config-token"]
              : ["browser", "existing", "config-token"];
        const method = await prompts.select(
          credentialsStep,
          order.map((key) => methods[key]),
        );
        const readAppToken = () =>
          readToken("SLACK_APP_TOKEN", "Paste the xapp- token with connections:write.", (v) =>
            /^xapp-.+/.test(v),
          );
        const readBotToken = () =>
          readToken(
            "SLACK_BOT_TOKEN",
            "Paste the Bot User OAuth Token beginning with xoxb-.",
            (v) => /^xoxb-.+/.test(v),
          );
        if (method === "config-token") {
          write(
            railBlock(
              theme,
              "1. In Slack apps, find Your App Configuration Tokens.\n" +
                "2. Click Generate Token, pick your workspace, and copy the token.",
            ),
          );
          await openLink(SLACK_APPS_URL, "Open Slack apps page to click 'Generate Token'?");
          const configToken = await readToken(
            "SLACK_CONFIG_TOKEN",
            "Paste your Slack app configuration token.",
            isSlackConfigToken,
          );
          const created = await createSlackAppFromManifest(configToken);
          write(
            theme.paint("lens", "✓") +
              "  Created Slack app " +
              inline(created.appId) +
              (created.appToken ? " and generated Socket Mode token" : "") +
              "\n" +
              rail(theme) +
              "\n",
          );
          owner ??= created.ownerId ?? undefined;
          write(
            railLine(
              theme,
              "3. In OAuth & Permissions, install to your workspace and copy xoxb-.",
            ) + "\n",
          );
          await openLink(
            created.oauthSettingsUrl,
            "Open OAuth & Permissions to install the app and copy xoxb- token?",
          );
          appToken = created.appToken ?? (await readAppToken());
          botToken = await readBotToken();
        } else {
          if (method === "browser") {
            const copied = (await io.copyText?.(SLACK_APP_MANIFEST_YAML)) ?? false;
            write(
              copied
                ? railLine(theme, "Copied the GetTomo Slack manifest YAML to your clipboard.") +
                    "\n"
                : railLine(theme, "Copy this Slack app manifest YAML:") +
                    "\n\n" +
                    SLACK_APP_MANIFEST_YAML +
                    "\n",
            );
            await openLink(slackManifestCreateUrl(), "Open Slack app creation page in browser?");
            write(
              railLine(theme, "1. From a manifest → choose workspace → paste YAML → Create.") +
                "\n",
            );
          }
          if (method === "existing")
            write(railLine(theme, "1. Open your Slack app at " + SLACK_APPS_URL + ".") + "\n");
          write(
            railBlock(
              theme,
              "2. Basic Information → App-Level Tokens → copy the xapp- token with connections:write.\n" +
                (method === "browser"
                  ? "3. OAuth & Permissions → Install to Workspace → copy Bot User OAuth Token."
                  : "3. OAuth & Permissions → copy Bot User OAuth Token (xoxb-)."),
            ),
          );
          appToken = await readAppToken();
          botToken = await readBotToken();
        }
      } else {
        appToken = io.env["SLACK_APP_TOKEN"] ?? "";
        botToken = io.env["SLACK_BOT_TOKEN"] ?? "";
      }
      const bot = await verifySlackCredentials({ appToken, botToken });
      botId = bot.bot;
      slackTeam = bot.team;
    } else if (network === "discord") {
      write(
        railBlock(
          theme,
          "1. Create an app at https://discord.com/developers/applications.\n" +
            "2. Open Bot → Reset Token → Copy.",
        ),
      );
      botToken = await readToken(
        "DISCORD_BOT_TOKEN",
        "Paste the bot token from the Discord Developer Portal.",
        (v) => /^[A-Za-z0-9_.-]+$/.test(v),
      );
      const bot = await verifyDiscordCredentials(botToken);
      botId = bot.botId;
      botDisplayName = bot.username;
      inviteUrl = bot.inviteUrl;
      if (prompts) await openLink(inviteUrl, "Open Discord bot invite link in browser?");
    } else {
      write(
        railBlock(
          theme,
          "1. Message @BotFather and send /newbot.\n2. Name the bot and copy its token.",
        ),
      );
      botToken = await readToken(
        "TELEGRAM_BOT_TOKEN",
        "Paste the bot token from @BotFather.",
        (v) => /^\d+:[A-Za-z0-9_-]+$/.test(v),
      );
      const bot = await verifyTelegramCredentials(botToken);
      botId = bot.botId;
      if (prompts) {
        await openLink(bot.botUrl, "Open bot in Telegram / browser (press Start there first)?");
        let updates = await inspectTelegramUpdates(botToken);
        if (!owner)
          while (
            !updates.owners.length &&
            !updates.conflict &&
            (await prompts.select(ownerStep, [
              { label: "Check again after sending /start", value: true },
              { label: "Enter numeric ID manually", value: false },
            ]))
          )
            updates = await inspectTelegramUpdates(botToken);
        if (!owner && updates.owners.length)
          owner = await prompts.select(ownerStep, [
            ...updates.owners.map(({ id, label }) => ({
              label: label + " (" + id + ")",
              value: id,
            })),
            { label: "Enter numeric ID manually", value: undefined },
          ]);
        if (!owner)
          write(
            railLine(
              theme,
              theme.paint("dim", "Tip: press Start in @" + bot.username + " first."),
            ) + "\n",
          );
        telegramChats = updates.chats.map(({ id, title }) => ({ id, label: title }));
      }
    }
    let ownerDisplay: string | undefined;
    if (!owner && prompts && network !== "telegram") {
      const detected = await pairOwner(
        prompts,
        ownerStep,
        network,
        descriptionName(botDisplayName),
        (code, signal, onReady) =>
          network === "slack"
            ? waitForSlackOwnerDm({
                appToken,
                botToken,
                team: slackTeam,
                bot: botId,
                code,
                signal,
                onReady,
              })
            : waitForDiscordOwnerDm({ botToken, botId, code, signal, onReady }),
      );
      if (detected) {
        owner = detected.ownerId;
        ownerDisplay = detected.username ? detected.username + " (" + owner + ")" : owner;
      }
    }
    if (!owner && prompts) {
      if (network === "slack")
        write(railLine(theme, "In Slack: open your profile → ⋮ → Copy member ID.") + "\n");
      if (network === "discord")
        write(
          railLine(
            theme,
            "In Discord: enable Developer Mode under Advanced, then copy your User ID from your profile.",
          ) + "\n",
        );
      owner = await prompts.text("Owner ID", { description: ownerHint, validate: verifyOwner });
    }
    if (!owner || verifyOwner(owner) || owner === botId)
      throw new UsageError("Choose a valid human owner ID.");
    settle(ownerStep, ownerDisplay ?? owner);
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
      if (prompts) write(railLine(theme, theme.paint("forge", inline(warning))) + "\n");
      else io.writeError?.(warning + "\n");
    }
    if (dm !== undefined) settle(dmStep, dm === "off" ? "Automatic fallback" : dm);
    else {
      const choice = await chooseDm();
      if (choice?.kind === "target") status = await saveDm(choice);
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
      await chooseBindings(
        prompts,
        theme,
        write,
        targets,
        bindings,
        discover,
        network,
        bindPattern,
      );
    }
  }

  if (prompts && targets.length && !bindings.length && (updating || network === "telegram")) {
    await chooseBindings(
      prompts,
      theme,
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

  let daemonStatus: Awaited<ReturnType<typeof runSetupDaemon>> | undefined;
  if (prompts) {
    daemonStatus = await runSetupDaemon("status", io, execute);
    const targetCwd = canonicalCwd(io.cwd);
    if (daemonStatus.running && (!daemonStatus.cwd || daemonStatus.cwd === targetCwd))
      settle(daemonStep, "running (PID " + daemonStatus.pid + ")");
    else if (
      await prompts.confirm(daemonStep, true, {
        description: daemonStatus.running
          ? "Switch running worker to this directory so " + networkLabels[network] + " works here."
          : "Starts a worker in this directory so " + networkLabels[network] + " can reply.",
      })
    ) {
      daemonStatus = await runSetupDaemon("start", io, execute);
    }
  }

  return {
    data: { network, action, welcomeDmSent, warning, inviteUrl, status },
    text: prompts
      ? summary(
          [
            networkLabels[network] + " pairing " + action + ".",
            ...(daemonStatus?.running ? ["Daemon: running (PID " + daemonStatus.pid + ")"] : []),
            "",
            "Next steps:",
            "gettomo " + network + " status",
            ...(daemonStatus?.running ? [] : ["gettomo bridge start"]),
          ],
          theme,
        )
      : networkLabels[network] + " pairing " + action + ".\n",
  };
}

async function pairOwner(
  prompts: PromptDriver,
  label: string,
  network: "slack" | "discord",
  botName: string,
  listen: (
    code: string,
    signal: AbortSignal,
    onReady: () => void,
  ) => Promise<{ ownerId: string; username?: string | undefined } | null>,
) {
  if (!prompts.wait) return null;
  const manual = {
    label: "Enter my user ID manually",
    description:
      network === "slack"
        ? "Paste your Slack member ID starting with U"
        : "Paste your numeric Discord user ID",
    value: "manual",
  } as const;
  let mode = await prompts.select(
    label,
    [
      {
        label: "Send a pairing DM to the bot now",
        description: "Detects your account automatically from a one-time pair code",
        value: "dm",
      },
      manual,
    ],
    { description: "Only messages from your verified owner account can run tasks." },
  );
  while (mode === "dm") {
    const code = generatePairingCode();
    const readyDescription = 'Send "pair ' + code + '" in a DM to ' + botName + " now.";
    let missed = false;
    const task = async (signal: AbortSignal, onReady: () => void) => {
      const result = await listen(code, signal, onReady);
      missed = !result && !signal.aborted;
      return result;
    };
    const result = await prompts.wait(label, task, {
      description: "Connecting to " + networkLabels[network] + " to listen for your pairing DM...",
      readyDescription,
    });
    if (result || !missed) return result;
    mode = await prompts.select("No pairing DM received yet", [
      { label: "Try waiting with a new pairing code", value: "dm" },
      manual,
    ]);
  }
  return null;
}

async function chooseBindings(
  prompts: PromptDriver,
  theme: Theme,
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
    write(railLine(theme, theme.paint("dim", hint)) + "\n");
    return;
  }
  const manual = "manual";
  const selected = await prompts.multiSelect(
    "Channel bindings (status only)",
    [
      ...channels.map(({ id, label }) => ({ label, value: id })),
      { label: "Enter a channel ID" + (network === "slack" ? " or #channel" : ""), value: manual },
    ],
    { description: "Channels where @mentions work. Posts status only unless shared." },
  );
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
