# Telegram and Discord

Pair a dedicated bot with your numeric owner ID. Discord also supports separate bot accounts for individual Friends under the same owner. An owner can start work in the directory where the GetTomo daemon runs. These requests can run local tools and consume provider credits. Keep bot tokens in your shell's secret store and out of chat, shell history and the repository.

## Guided pairing

After running `gettomo setup` (or creating Friends from the [quick start](quick-start.md)), pair Telegram or Discord interactively from your trusted project directory:

```sh
gettomo telegram setup
gettomo discord setup
gettomo daemon start
```

- **Telegram (`gettomo telegram setup`):** Create a bot with `@BotFather` (`/newbot`), paste the token into the masked prompt, open the printed `https://t.me/<bot>` link and press **Start**, then pick your discovered numeric user ID (or enter it manually) and check any groups the bot has joined.
- **Discord (`gettomo discord setup`):** Create an app and bot in the [Discord Developer Portal](https://discord.com/developers/applications), paste the bot token into the masked prompt, open the generated OAuth2 invite URL (`View Channel`, `Send Messages`, `Read Message History`, `Create Public Threads`, `Send Messages in Threads`) to add the bot to your server, enter your numeric Discord user ID (enable **User Settings → Advanced → Developer Mode**), and select server text channels to bind.
- **Scripted one-liner:** Export `TELEGRAM_BOT_TOKEN` or `DISCORD_BOT_TOKEN` and pass `--yes --owner <id>` with repeatable status-only `--bind <channel>=<target>`, for example `gettomo telegram setup --yes --owner 123456789 --dm @engineering --bind '-1001234567890=@engineering'`. Add `--replace` to replace an existing pairing.

## Telegram

Create a dedicated bot with [BotFather](https://core.telegram.org/bots/features#botfather). Set `TELEGRAM_BOT_TOKEN` in the environment for the connect command. Use your numeric Telegram user ID, not a username. Start a private conversation with the bot first.

```sh
gettomo telegram connect --owner 123456789 --dm max
gettomo telegram status
gettomo telegram bind -1001234567890 @engineering
```

The last command is optional. Invite the bot to your group and use its negative chat ID. Start a request with `@YourBot investigate the login failure`. The adapter uses [long polling](https://core.telegram.org/bots/api#getupdates). It refuses a bot with a configured webhook. Stop any other poller first. A fresh pairing ignores messages dated before setup.

## Discord

Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Set `DISCORD_BOT_TOKEN` in the environment for connect. Enable Developer Mode in Discord to copy your own user ID and a channel ID. Invite the bot with View Channel, Send Messages and Read Message History for that channel.

```sh
gettomo discord connect --owner 123456789012345678 --dm max
gettomo discord status
gettomo discord bind 234567890123456789 @engineering
```

The adapter uses the [Gateway](https://docs.discord.com/developers/events/gateway) and bot REST API. It requests direct and guild message events. Use a real bot mention to start a channel request. Mention the bot again on a channel reply if Discord omits message content. Outgoing messages suppress mention notifications.

### Give a Friend its own Discord account

Connect the primary bot first. Create and invite a separate Discord application and bot for the Friend. Give it View Channel, Send Messages and Read Message History in the channels where the owner will mention it. Load that bot's token as `DISCORD_BOT_TOKEN` for this command.

```sh
gettomo discord connect --friend max
gettomo discord status
```

Select the Friend's bot from Discord's mention menu in a bound channel. The request goes to that Friend, and the reply comes from its bot account. Reply to that account's message to continue the same session. A private DM to the Friend's bot goes directly to that Friend. Use the primary bot's DM for cross-session commands such as `link #12`.

### Team task threads

Bind the channel to a group and mention the primary GetTomo bot. Give the primary bot Create Public Threads and Send Messages in Threads in addition to its channel permissions. Use a server text channel that supports creating a thread from a message.

```sh
gettomo discord bind 234567890123456789 @engineering --activity detailed
```

The thread attached to your request shows the lead, assignments, their status and prerequisite handoffs. Mention the primary bot in a new message inside the thread or reply to a message GetTomo recognizes as part of that task. Include a real mention in your reply if Discord omits the content. Detailed activity shows changes as GetTomo observes them. Use `--activity summary` for lead updates and a summary of assignments and handoffs when the turn ends. The activity setting appears in `gettomo discord status`.

To share the team's final answer, add `--share-results` to the group binding. Everyone who can see the thread can read the shared answer. Assignment instructions, worker replies and tool output are excluded from status updates. If the thread cannot be created or verified, GetTomo blocks the turn. Check `gettomo discord status` for the affected thread before submitting a fresh request.

### Show answers in a trusted Discord channel

Discord bindings created from the CLI show task status by default. To include Max’s answers in a channel, replace the example ID with the channel ID and run the following command.

```sh
gettomo discord bind 234567890123456789 max --share-results
gettomo discord status
```

Check for `(share results)` next to the channel. Start a fresh message by selecting the bot from Discord’s mention menu. Only the paired owner can send work. **Everyone who can read the channel can see the answers**, which may include private project details. A Friend account can share its answer only when the binding explicitly shares results for that same Friend. Discord delivers long answers in multiple replies with mention notifications suppressed.

To return to status only, run `gettomo discord bind 234567890123456789 max`. Changing the binding invalidates older reply chains. Use a new mention after changing it. Already posted messages remain visible.

## Continue a conversation

Start `gettomo daemon start` in your trusted project directory. An already running coordinator picks up new pairings. Each bot accepts messages only from its configured owner. The optional `--dm` names the default Friend or group. In a DM, send `max: investigate the login issue` or `@engineering: plan the fix`. Reply to a bot response to continue the same session. An unrelated reply does not start work.

Send `tasks`, `sessions`, `status #12`, `suggest login redirect` or `briefing` as a fresh DM. To move work from another channel, send `link #12` and reply to its confirmation, or send `resume #12 check the fix`. Use a completed task on the same host. A link sends no prompt. It continues the session with its current history, including work done elsewhere. Discord team continuations in the bot's verified DM include the final report after successful assignments. DM results may include private project context. Telegram groups show status only. Discord channels can [opt into full answers](#show-answers-in-a-trusted-discord-channel). Handle permissions in the configured runtime.

Both services support `suggestions on|off` and `briefing HH:MM|off` with the same [owner DM behavior](slack.md#suggestions-and-daily-briefings). Settings are independent. For example, `gettomo telegram briefing 09:00` enables the daily Telegram DM. The bot needs an existing private chat. No schedule is enabled automatically.

Use `gettomo discord unbind 234567890123456789` or `gettomo telegram unbind -1001234567890` to retire a binding. Use `gettomo discord disconnect --friend max` to remove a Friend pairing. `gettomo discord disconnect` removes the primary pairing and its readable Friend pairings and queued work. Use `gettomo telegram disconnect` to remove its bot pairing and queue. Revoke compromised tokens at the provider. Existing tasks and sessions remain available.

## Delivery and recovery

Treat `telegram.db` and `discord.db` in the GetTomo home as secrets. They contain plaintext credentials, pending prompts and thread links in owner-only files. Telegram persists each update offset with the accepted message. Discord can resume an interrupted Gateway session in process and remembers accepted messages across restarts. Messages sent during downtime can be missed. Outgoing posts are best effort. Check local tasks before resubmitting a request. If a store is unreadable, stop the GetTomo daemon, preserve the file and repair it before reconnecting. Discord status identifies unreadable Friend pairings, messages, reply links, bindings and preferences that need repair. Healthy Friends can continue while a damaged briefing preference disables scheduled briefings. If the primary bot's suggestions setting needs repair, use an explicit Friend or group name in new DMs.

If GetTomo cannot verify the owner's Discord DM, status identifies the deferred request. GetTomo retains it for retry while processing eligible server requests. A failed reply delivery appears separately, and its task remains available in GetTomo.

If a Discord pairing disagrees with its saved identity, GetTomo pauses that pairing and retains its queued requests. An unreadable primary credential pauses only the primary bot while the saved routing identity remains valid. You can still inspect or remove bindings, or turn off result sharing by rebinding a readable channel to the same target without `--share-results`. Queued work with inconsistent request or delivery records stays blocked until repaired. Check `gettomo discord status` for the affected pairing or request.

## Chat commands

Use `/whats-going-on`, `/daily-review`, `/team`, `/tasks`, or `/help` for
instant views. Telegram's menu uses underscores, for example `/daily_review` or
`/daily_review@YourBot`. Discord registers native commands on the primary bot.
Discord native channel responses are private to the owner unless the binding
shares results. Telegram groups only show status and task metadata.

Start a new DM with `engineering: <request>`, `@engineering: <request>`, or
`max: <request>` to pick a team or teammate. With no configured DM target,
GetTomo prefers `@engineering`, then a sole team or teammate, and asks you to
pick if the target is ambiguous. Reply to the bot's updated DM to continue.

Create `$GETTOMO_HOME/commands.yaml` to change menu descriptions, disable entries,
or add read-only commands. On POSIX, keep this file private with mode `0600`. Changes apply when you invoke a command. The native
menus refresh when the bot connects.

```yaml
daily-review:
  description: Review today's work
tasks:
  enabled: false
review-api:
  description: Review the API
  target: '@engineering'
  prompt: Review the API for $ARGUMENTS
```

Run `/tomo review-api authentication` or select the custom entry. The full
argument text replaces `$ARGUMENTS`. If the template has no placeholder,
GetTomo appends any arguments. Repair invalid settings locally before setup.

## Bind from chat

Mention the primary bot with `bind` or use `/tomo bind` in the channel or group. GetTomo uses your DM default or the team's default target. Discord shares replies with everyone who can read the channel. Add `status` for status-only updates. Telegram group bindings always show status only. Use `unbind` after the mention to disconnect the channel or group. These confirmations go to the owner privately.

Mention the primary bot with `channels` in a channel or group, or send `channels` in its DM, to see available channels and saved bindings privately. Send `bind <channel> [target] [status|share]` or `unbind <channel>`. Use a Discord channel mention, name or numeric ID, or a Telegram group's negative numeric ID.

Chat `bind` and `unbind` run once on receipt, so send the command again if the daemon stops before confirming.
