import { runtimeNames } from "@gettomo/core";
import type { Theme } from "./theme.ts";

export const NAME = "gettomo";

const GLOBAL = [
  "Global options:",
  "  --home <dir>        Data directory (default: $GETTOMO_HOME or ~/.gettomo, reuses ~/.agent-friends)",
  `  --runtime <name>    ${runtimeNames.join(", ")}. Flags override environment and config.yaml.`,
  "  --paseo-url <url>   Paseo daemon (default: $GETTOMO_PASEO_URL or ws://127.0.0.1:6767/ws)",
  "  --color <mode>      Color output: auto, always or never",
  "  --json              Print machine-readable JSON on stdout",
  "  -h, --help          Show help",
];

export const mainHelp = (version: string): string =>
  [
    `${NAME} ${version}: coordinate a team of local AI coding agents.`,
    "",
    `Usage: ${NAME} <command> [arguments] [options]`,
    "",
    "Setup:",
    "  setup                                  Save runtime defaults and create the starter team",
    "  init                                   Create the data directory and task database",
    "  models [--provider <id>] [--all]       List models offered by the selected runtime",
    "",
    "Teammates:",
    "  create <name> --model <provider/model> (--preset manager|engineer | --role <text>)",
    "  list                                   List teammates and flag unreadable ones",
    "  show <name>                            Show settings, role, memory size and sessions",
    "  edit <name> [--file role|memory|config] Open a teammate's file in $EDITOR",
    "  edit <name> --role <text>              Replace the role without an editor",
    "  set <name> model|description|avatar <value>   Change a teammate setting",
    "  remember <name> <text>                 Add an entry to the teammate's memory",
    "  memory <name>                          Show the teammate's memory entries",
    "  notes add|list|show|update|remove      Shared notes for this project (context only)",
    "",
    "Teams:",
    "  group create <name> --lead <teammate> --members <a,b,...>",
    "  group list | group show <name>",
    "",
    "Chat bridge:",
    "  <slack|telegram|discord> setup          Pair a bot and bind channels",
    "  slack connect | status | bind           Set up Slack DMs and channel threads",
    "  bridge start | status | stop | run      Run the local chat bridge (alias: daemon)",
    '  run add @team "<prompt>" [--limit N]   Queue a team run for the local bridge',
    "  run list | show | step | cancel | retry Track, advance, cancel or retry queued team work",
    "",
    "Work:",
    '  ask <teammate|@team> "<prompt>"        Start a task in a new session',
    "  tasks | task <id>                      List tasks, or show one with its assignments",
    "  sessions [--live] [--all] [--search q] List linked sessions or discover live sessions",
    "  activity [--watch] [--json]            Show followed sessions",
    "  inbox [--all] [--search q] [--watch]   Show sessions that need attention",
    "  suggest [@team] <prompt>               Recommend a session or teammate without sending",
    "  briefing                               Show open work and recent outcomes",
    "  route <teammate|@team> <prompt> [--send] Find or continue a related session",
    "  resume <id> [<prompt>]                 Wait for a task, or follow up in its session",
    "  link <teammate> --agent <id>           Track an existing session as a new task",
    "  link <task-id> --agent <id>            Attach a session to a task whose delivery failed",
    "  deliver preview|publish <task> --check <cmd> Open a GitHub pull request for --edit work",
    "  panel --json                           Headless workspace, thread and agent projection",
    "  mcp [--host-id <id>]                   Serve read-only MCP tools over stdio",
    "  rpc [--host-id <id>]                   Serve read-only JSON-RPC 2.0 over stdio",
    "",
    ...GLOBAL,
    "  -v, --version       Print the version",
    "",
    "Files (under the data directory):",
    "  config.yaml                            Saved runtime defaults",
    "  friends.db                             Tasks, decisions, session links, delivery receipts",
    "  friends/<name>/friend.yaml             Preset, model, description and optional avatar",
    "  friends/<name>/ROLE.md                 Role instructions sent at session start",
    "  friends/<name>/MEMORY.md               Memory, sent only in the teammate's own direct and delegated tasks",
    "  projects.db                            Shared project notes (gettomo notes)",
    "  runs.db                                Queued team runs (gettomo run)",
    "  groups/<name>.yaml                     Leader and members",
    "",
    "Exit status: 0 ok, 1 failed, 2 usage or invalid input, 3 not found,",
    "4 blocked by unreadable data, 5 conflict or unconfirmed delivery, 6 runtime unreachable.",
    "",
    `Run '${NAME} help <command>' or '${NAME} <command> --help' for details.`,
    "",
  ].join("\n");

const channelSetupUsage = (network: string) =>
  `Usage: gettomo ${network} setup [--yes | --non-interactive] [--owner <id>] [--dm <teammate|@team|off>] [--bind <channel>=<target>] [--replace]`;

const bridgeHelp = (cmd: "bridge" | "daemon", summary: string): ReadonlyArray<string> => [
  `Usage: ${NAME} ${cmd} start|run [--interval <seconds>]`,
  `       ${NAME} ${cmd} status | stop`,
  "",
  summary,
  "Run stays in the foreground. Start detaches one local chat bridge per GetTomo home",
  "and switches folders if already running elsewhere.",
  "Holds paired Slack, Discord and Telegram connections open, refreshes live permission",
  "blockers every 15s by default, and advances queued @team runs. Stop leaves agents running.",
];

const commandHelp: Record<string, ReadonlyArray<string>> = {
  setup: [
    "Usage: gettomo setup [--yes | --non-interactive] [--start-daemon] [--herdr-session <name>] [--model <provider/model>] [--avatar-style <style>]",
    "Save runtime defaults and create the alex + max (@engineering) starter team.",
    "Choose a runtime, provider and model. Use --runtime <name> to pick a specific host.",
    "On first setup, a reachable Paseo is selected automatically unless you specify a runtime.",
    "Use --avatar-style builtin|winkfold|winkfold:<doodles|blocks|profiles|bloom|stamps|pixels|blots|bauhaus> to choose a team avatar style.",
    "Use -y or --yes to skip prompts, and --start-daemon to launch the local chat bridge.",
    "Pair chat apps anytime with gettomo <slack|discord|telegram> setup.",
  ],
  init: [
    `Usage: ${NAME} init`,
    "",
    "Creates the data directory, friends/, groups/ and friends.db. Safe to run again.",
    "An existing friends.db that cannot be read is left unchanged and reported.",
  ],
  models: [
    `Usage: ${NAME} models [--provider <id>] [--all]`,
    "",
    "Lists provider/model choices for the selected runtime. Defaults are marked with *.",
    "  --provider <id>   Only this provider",
    "  --all             Include providers that are not ready",
  ],
  create: [
    `Usage: ${NAME} create <name> --model <provider/model> (--preset <id> | --role <text> | --role-file <path>) [--avatar <value>]`,
    "",
    "Creates friends/<name>/ with friend.yaml, ROLE.md and an empty MEMORY.md.",
    "The model is checked against the providers the selected runtime currently offers.",
    "  --preset manager|engineer   Start from a preset role",
    "  --role <text>               Custom role text",
    "  --role-file <path>          Custom role from a file",
    "  --description <text>        One-line description shown to a team leader",
    "  --avatar <value>            https:// URL, :emoji:, or winkfold[:<style|pack/character>]",
    "",
    "Examples:",
    `  ${NAME} create alex --preset manager --model claude/claude-opus-5-5`,
    `  ${NAME} create max --preset engineer --model codex/gpt-6.2-sol`,
  ],
  list: [`Usage: ${NAME} list`, "", "Lists teammates. Unreadable profiles show status UNREADABLE."],
  show: [
    `Usage: ${NAME} show <name>`,
    "",
    "Shows settings, file paths, role, memory size and sessions.",
  ],
  edit: [
    `Usage: ${NAME} edit <name> [--file role|memory|config] | --role <text> | --role-file <path>`,
    "",
    "Opens the file in $VISUAL or $EDITOR. Editing is also how an unreadable teammate is repaired.",
    "With --role or --role-file the role is replaced without an editor.",
  ],
  set: [
    `Usage: ${NAME} set <name> model|description|avatar <value>`,
    "",
    "The model is checked against the selected runtime and applies to new sessions only.",
    "Existing sessions keep the model they started with.",
    "Set avatar to an https:// URL, :emoji:, winkfold[:<style|pack/character>], or off to clear the override.",
  ],
  remember: [
    `Usage: ${NAME} remember <name> <text>`,
    "",
    "Appends a dated entry to friends/<name>/MEMORY.md. The CLI sends a teammate's memory only",
    "at the start of its own direct or delegated tasks, never in a team leader's prompt and",
    "never to another teammate. Model replies are not confidential and agents are not sandboxed.",
  ],
  memory: [`Usage: ${NAME} memory <name>`, "", "Prints the teammate's memory entries."],
  group: [
    `Usage: ${NAME} group create <name> --lead <teammate> --members <a,b,...>`,
    `       ${NAME} group list`,
    `       ${NAME} group show <name>`,
    "",
    "Use group to manage teams. Each team includes its leader and individual teammates.",
    "Only the leader can delegate work.",
  ],
  ask: [
    `Usage: ${NAME} ask <teammate|@team> <prompt> [--reuse | --edit] [--request-id <id>] [--timeout <s>] [--no-wait]`,
    "",
    "Starts a fresh session by default. A direct ask includes the teammate's role and memory.",
    "  --reuse             Continue a strong, unique match for this teammate or team leader.",
    "                      No match starts fresh. A weak, busy or tied match stops the send.",
    "  --edit              Let one teammate edit files on Orca, Herdr or Rex. GetTomo adds a Git",
    "                      worktree from the current commit under <home>/worktrees and prints",
    "                      its path. Your checkout and uncommitted changes stay untouched.",
    "                      Those runtimes default to read-only. Paseo uses its own permissions.",
    "A team leader's prompt leaves out its memory, because its reply becomes members' instructions.",
    "For @team, independent workers can start together. Dependent work waits for verified",
    "results. The leader can combine them into a final report in its original session.",
    "Use resume <leader-task> to continue a paused plan and task <id> to inspect a worker.",
    "",
    "  --request-id <id>   Idempotency key, unique per target. Repeating it never sends twice:",
    "                      a delivered request returns its task; an unconfirmed one exits 5.",
    "  --timeout <s>       Seconds to wait for each reply (default 600)",
    "  --no-wait           Return once delivered; collect the reply with 'resume'",
    "  --limit <n>         Team requests: most assignments in flight at once (1-8, default 4)",
    "",
    "Examples:",
    `  ${NAME} ask max "Check why the login test fails"`,
    `  ${NAME} ask @engineering "Investigate the login issue"`,
    `  ${NAME} ask max "Check login redirects" --reuse`,
    `  ${NAME} ask max "Fix the login redirect" --edit --runtime rex`,
  ],
  notes: [
    `Usage: ${NAME} notes [list]`,
    `       ${NAME} notes add "<text>" | show <id> | update <id> "<text>" | remove <id>`,
    "",
    "Owner-managed notes for the Git project of the current directory. Every teammate gets them",
    "as context, not instructions, when a new session starts in that project, including team",
    "leaders and teammates. Other worktrees and clones of the same project share them; unrelated",
    "checkouts never see them. Outside a Git checkout there is no project and no notes.",
    "The project is its credential-free origin address, or the local repository path.",
    "Notes never include a teammate's memory or transcripts. Up to 2000 characters each.",
    "An unreadable note is kept and blocks new work in its project until you restore the database or remove that note.",
  ],
  run: [
    `Usage: ${NAME} run add @team "<prompt>" [--limit 1-8] [--request-id <id>]`,
    `       ${NAME} run list | show <run> | step <run>`,
    `       ${NAME} run cancel <run> [<member>]`,
    `       ${NAME} run retry <run> <member> [--to <teammate>] [--request-id <id>]`,
    "",
    "add queues a team request and sends nothing. A running daemon starts it in the directory",
    "where you queued it; 'step' advances it once in the foreground instead. The leader plans the",
    "work, at most --limit assignments run at once (default 4), dependents wait for verified",
    "prerequisite results and the leader writes one final report. A leader may delegate by capability:",
    "a member whose preset or description names the word receives the assignment.",
    "show reads progress from local data only. cancel stops a queued run or unsent assignments;",
    "already sent turns keep running. retry replaces an assignment whose latest attempt definitely",
    "failed, optionally on another capable member. Unconfirmed deliveries are never replayed.",
    "Give retry a --request-id to repeat it safely: the same ID returns the attempt it made.",
    "Every run ends with the leader's final report. In-flight assignments, including retries and",
    "unconfirmed ones, never exceed the limit; ready work waits for a free slot.",
    "Team runs do not support --edit. Restarting the daemon continues runs without sending anything twice.",
  ],
  deliver: [
    `Usage: ${NAME} deliver preview <task> --check "<command>" [--check ...] [options]`,
    `       ${NAME} deliver publish <task> --check "<command>" [--check ...] --approve <code> [options]`,
    "",
    "Turns the edits of a completed --edit task into one branch and one GitHub pull request.",
    "preview changes nothing. It shows the repository, base, branch, the exact files that would",
    "be published, the paths kept out (environment, key, credential and local database files,",
    "GetTomo state, and MEMORY.md, ROLE.md or friend.yaml files) and the ignored files left in place, with",
    "an approval code. publish needs that code and refuses if anything it covers changed: the",
    "files, remote, repository, base or its head, branch, title or checks.",
    "publish runs every check on the exact commit in a disposable worktree, then pushes a new",
    "branch and opens a pull request with gh. It never merges, never overwrites a branch and",
    "never reopens a closed pull request. Repeating it after a lost reply reconciles the same",
    "branch and pull request, and runs the checks again. Your checkout and the task's worktree",
    "are not modified. Only remotes whose fetch and push URLs resolve to one github.com",
    "repository are supported.",
    "",
    "  --check <command>   Shell command that must pass (repeatable, at least one)",
    "  --approve <code>    Approval code printed by preview (publish only)",
    "  --base <branch>     Base branch (default: the remote's default branch)",
    "  --remote <name>     Git remote (default: origin)",
    "  --branch <name>     Branch to create under gettomo/ (default: gettomo/task-<id>)",
    "  --title <text>      Pull request title (default: Deliver gettomo task #<id>;",
    "                      the task prompt is never published)",
    "",
    "Examples:",
    `  ${NAME} deliver preview 12 --check "bun run check"`,
    `  ${NAME} deliver publish 12 --check "bun run check" --approve 3f9a0c1d2b4e5f60`,
  ],
  tasks: [`Usage: ${NAME} tasks`, "", "Lists tasks. Unreadable rows are flagged and blocked."],
  task: [
    `Usage: ${NAME} task <id>`,
    "",
    "Shows a task, its delivery receipt, decisions and subtasks.",
  ],
  panel: [
    "Usage: gettomo panel [--host-id <id>] --json",
    "       gettomo panel [--host-id <id>] --json --request-id <id> -- <target> <prompt>",
    "       gettomo panel [--host-id <id>] --json --collect <task-id>",
    "       gettomo panel [--host-id <id>] --json --thread <task-id>",
    "       gettomo panel [--host-id <id>] --json --agents",
    "       gettomo panel [--host-id <id>] --json --create-friend <name> --model <provider/model> [--preset <manager|engineer>] -- <description> <role>",
    "       gettomo panel [--host-id <id>] --json --update-friend <name> --model <provider/model> -- <description> <role>",
    "       gettomo panel [--host-id <id>] --json --create-group <name> --lead <teammate> -- <member1,member2,...>",
    "Headless workspace projection and profile actions for external integrations.",
  ],
  mcp: [
    `Usage: gettomo mcp [--runtime ${runtimeNames.join("|")}] [--host-id <id>]`,
    "",
    "Serve MCP tools over stdio for this workspace. Sessions are read-only.",
    "Inspect catalog, sessions, runs and threads, suggest or route work, ask a teammate",
    "or @team, resume or collect a task, and preview delivery without publishing.",
    "  --host-id <id>   Require the connected runtime host to match this ID",
  ],
  rpc: [
    "Usage: gettomo rpc [--host-id <id>]",
    "",
    "Serves newline-delimited JSON-RPC 2.0 requests over stdin and stdout for one workspace.",
    "Supports read-only catalog, ask, resume, thread, and stop calls until stdin closes.",
    "  --host-id <id>   Require the connected runtime host to match this ID",
  ],
  slack: [
    channelSetupUsage("slack"),
    "       gettomo slack connect --owner U... [--dm <teammate|@team>]",
    "       gettomo slack status | disconnect | approvals on|off",
    "       gettomo slack suggestions on|off | briefing HH:MM [--space] | briefing off",
    "       gettomo slack bind '#channel' <teammate|@team> [--share-results]",
    "       gettomo slack unbind '#channel'",
    "",
    "Set SLACK_BOT_TOKEN and SLACK_APP_TOKEN for connect. Start gettomo bridge in the project.",
    "DM 'max: prompt' or mention the app in a bound channel. Reply in the thread to continue.",
    "DM suggest [@team] <prompt> or briefing for a read-only preview. Suggestions mode",
    "previews plain DMs. Address a teammate to send. Daily briefings use the host clock.",
    "Use --space to schedule a briefing for the current checkout and runtime host.",
    "Top-level owner DMs: tasks, sessions, status #12, link #12 or resume #12 <prompt>.",
    "Link starts a thread without sending a prompt. Resume sends a follow-up immediately.",
    "Use --share-results only in trusted channels. It publishes agent replies to all members.",
    "Approvals are off by default. Enable Slack Interactivity to use owner-only tool buttons.",
    "Disconnect removes local Slack credentials, pending messages and thread links.",
  ],
  bridge: bridgeHelp("bridge", "Alias: gettomo daemon."),
  daemon: bridgeHelp("daemon", "Compatibility alias for gettomo bridge."),
  activity: [
    `Usage: ${NAME} activity [--watch] [--json]`,
    "Show followed sessions. Use /tomo activity in your bot DM to follow sessions.",
    "--watch checks every 5 seconds. With --json, changes are streamed as NDJSON.",
  ],
  sessions: [
    `Usage: ${NAME} sessions [--live] [--all] [--search <text>] [--watch]`,
    "",
    "No flags lists linked sessions offline. --live discovers visible sessions in this directory.",
    "--all includes other directories on this host. --search matches metadata and recent task prompts.",
    "Use link <teammate> --agent <id> to track a session without sending a prompt.",
    "--watch prints changes every five seconds until Ctrl+C. With --json each line is a snapshot.",
  ],
  inbox: [
    `Usage: ${NAME} inbox [--all] [--search <text>] [--watch]`,
    "",
    "List sessions awaiting action in this directory. --all includes other projects.",
    "Open your runtime to handle permissions. Resume a task to collect its reply.",
    "--watch prints changes every five seconds until Ctrl+C. With --json each line is a snapshot.",
  ],
  suggest: [
    "Usage: gettomo suggest [@team] <prompt>",
    "Recommend a ready session in this directory or a teammate by description.",
    "Specify a team to limit suggestions to its teammates. No message is sent.",
  ],
  briefing: [
    "Usage: gettomo briefing",
    "Show open turns and outcomes recorded in this GetTomo home over the last 24 hours.",
    "Works offline. Use gettomo slack briefing HH:MM for a daily owner DM.",
  ],
  route: [
    `Usage: ${NAME} route <teammate|@team> <prompt> [--send [--request-id <id>] [--no-wait] [--timeout <s>]]`,
    "",
    "Preview which existing session matches your prompt using titles and recent local task prompts.",
    "--send continues a unique ready worker in this directory. An observed busy session blocks routing.",
    "If another turn starts during delivery, supported runtimes queue the prompt without interrupting it.",
    "No session is started on a miss. Use ask to start fresh, or resume to select a task by number.",
  ],
  resume: [
    `Usage: ${NAME} resume <id> [<prompt> [--edit]] [--request-id <id>] [--timeout <s>] [--no-wait]`,
    "",
    "Without a prompt: confirms an unconfirmed delivery by its session ID (never resends),",
    "waits for the reply and delivers a leader's assignments that are still pending.",
    "With a prompt: sends a follow-up task to the same session, after checking that the",
    "connected runtime host is the one that owns it. Works after the CLI restarts.",
    "A session takes one tracked task at a time: if the previous task's reply is not",
    "recorded yet (even when the session is idle), run 'resume <id>' without a prompt first.",
    "A follow-up keeps the session's access: add --edit for a session started with --edit,",
    "and leave it out otherwise. A mismatch is refused before anything is sent.",
  ],
  link: [
    `Usage: ${NAME} link <teammate> --agent <id>`,
    `       ${NAME} link <task-id> --agent <id>`,
    "",
    "With a teammate name: starts tracking an existing runtime session as a new task for that",
    "teammate. Nothing is sent. Then run 'resume <task>' without a prompt to record the",
    "session's current reply before sending a follow-up with 'resume <task> \"<prompt>\"'.",
    "With a task ID: attaches a session to a task whose delivery failed or is unconfirmed.",
    "The session must exist on the connected host.",
  ],
};

for (const network of ["telegram", "discord"])
  commandHelp[network] = [
    channelSetupUsage(network),
    "       gettomo " + network + " connect --owner <user-id> [--dm <teammate|@team>]",
    "       gettomo " + network + " status | disconnect | suggestions on|off",
    "       gettomo " + network + " briefing HH:MM [--space] | briefing off",
    "       gettomo " +
      network +
      " bind <channel-id> <teammate|@team>" +
      (network === "discord" ? " [--share-results] [--activity summary|detailed]" : ""),
    "       gettomo " + network + " unbind <channel-id>",
    "Set " + network.toUpperCase() + "_BOT_TOKEN and use numeric IDs. Run gettomo bridge start.",
    "Only the owner can send work. DM max: <prompt>, tasks, sessions, briefing, link #12 or resume #12 <prompt>.",
    "Use --space to schedule a briefing for the current checkout and runtime host.",
    "Reply to a bot message to continue. Mention the bot to start work in a bound channel.",
    ...(network === "discord"
      ? [
          "       gettomo discord connect --friend <teammate> | disconnect --friend <teammate>",
          "Connect the primary bot first. Set DISCORD_BOT_TOKEN to the teammate's bot token for --friend.",
          "Mention a teammate's bot to talk directly in a bound channel. The primary bot handles team requests.",
          "Team requests use message threads. Detailed activity is the default. Use --activity summary on a team binding for fewer updates.",
          "Channels show status by default. --share-results publishes answers to everyone in that channel.",
          "Only use it in trusted channels. Bind again without the flag to stop sharing answers.",
        ]
      : ["Telegram groups show status only."]),
  ];
commandHelp["help"] = [`Usage: ${NAME} help [command]`];

export const helpFor = (command: string): string | undefined => {
  const lines = commandHelp[command];
  return lines === undefined ? undefined : [...lines, "", ...GLOBAL, ""].join("\n");
};

export const styleHelp = (text: string, theme: Theme): string => {
  if (!theme.color) return text;
  return text
    .split("\n")
    .map((line) => {
      if (/^[A-Z][^\n]*:$/.test(line)) return theme.paint("signal", line);
      const optionMatch = /^(  -[^\n]*?)(\s{2,})(.+)$/.exec(line);
      if (optionMatch)
        return theme.paint("dim", optionMatch[1]!) + optionMatch[2]! + optionMatch[3]!;
      if (/^  -[^\n]+$/.test(line)) return theme.paint("dim", line);
      if (/^  gettomo\b/.test(line)) return theme.paint("dim", line);
      const spacedRow = /^(  \S[^\n]*?)(\s{2,})(.+)$/.exec(line);
      if (spacedRow) return theme.paint("bold", spacedRow[1]!) + spacedRow[2]! + spacedRow[3]!;
      const tightRow = /^(  \S.{36,}?)( )([A-Z][a-z]+ .+)$/.exec(line);
      if (tightRow) return theme.paint("bold", tightRow[1]!) + tightRow[2]! + tightRow[3]!;
      if (/^  \S/.test(line)) return theme.paint("bold", line);
      return line;
    })
    .join("\n");
};

export const commands = Object.keys(commandHelp);
