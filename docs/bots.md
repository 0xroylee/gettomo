# Telegram and Discord

Use one dedicated bot per service and one numeric owner ID per bot. An owner can start work in the directory where the Friends daemon runs. These requests can run local tools and consume provider credits. Keep bot tokens in your shell's secret store and out of chat, shell history and the repository.

## Telegram

Create a dedicated bot with [BotFather](https://core.telegram.org/bots/features#botfather). Set `TELEGRAM_BOT_TOKEN` in the environment for the connect command. Use your numeric Telegram user ID, not a username. Start a private conversation with the bot first.

```sh
friends telegram connect --owner 123456789 --dm max
friends telegram status
friends telegram bind -1001234567890 @engineering
```

The last command is optional. Invite the bot to your group and use its negative chat ID. Start a request with `@YourBot investigate the login failure`. The adapter uses [long polling](https://core.telegram.org/bots/api#getupdates). It refuses a bot with a configured webhook. Stop any other poller first. A fresh pairing ignores messages dated before setup.

## Discord

Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Set `DISCORD_BOT_TOKEN` in the environment for connect. Enable Developer Mode in Discord to copy your own user ID and a channel ID. Invite the bot with View Channel, Send Messages and Read Message History for that channel.

```sh
friends discord connect --owner 123456789012345678 --dm max
friends discord status
friends discord bind 234567890123456789 @engineering
```

The adapter uses the [Gateway](https://docs.discord.com/developers/events/gateway) and bot REST API. It requests direct and guild message events. Use a real bot mention to start a channel request. Mention the bot again on a channel reply if Discord omits message content. Outgoing messages suppress mention notifications.

## Continue a conversation

Start `friends daemon start` in your trusted project directory. An already running coordinator picks up new pairings. Each bot accepts messages only from its configured owner. The optional `--dm` names the default Friend or group. In a DM, send `max: investigate the login issue` or `@engineering: plan the fix`. Reply to a bot response to continue the same session. An unrelated reply does not start work.

Send `tasks`, `sessions`, `status #12`, `suggest login redirect` or `briefing` as a fresh DM. To move work from another channel, send `link #12` and reply to its confirmation, or send `resume #12 check the fix`. Use a completed task on the same host. A link sends no prompt. It continues the session with its current history, including work done elsewhere. DM results may include private project context. Bound group channels get status only. Handle permissions in Paseo.

Both services support `suggestions on|off` and `briefing HH:MM|off` with the same [owner DM behavior](slack.md#suggestions-and-daily-briefings). Settings are independent. For example, `friends telegram briefing 09:00` enables the daily Telegram DM. The bot needs an existing private chat. No schedule is enabled automatically.

Use `friends discord unbind 234567890123456789` or `friends telegram unbind -1001234567890` to retire a binding. Use `friends discord disconnect` or `friends telegram disconnect` to remove local credentials and queued work for one bot. Revoke compromised tokens at the provider. Existing tasks and sessions remain available.

## Delivery and recovery

Treat `telegram.db` and `discord.db` in the Friends home as secrets. They contain plaintext credentials, pending prompts and thread links in owner-only files. Telegram persists each update offset with the accepted message. Discord can resume an interrupted Gateway session in process. Messages sent during downtime can be missed. Outgoing posts are best effort. Check local tasks before resubmitting a request. If a store is unreadable, stop the Friends daemon, preserve the file and repair it before reconnecting.
