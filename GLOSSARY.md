# GetTomo

GetTomo connects a chat headquarters in Slack, Discord, or Telegram to coding teammates and teams running local sessions on your machine.

## Coordination hierarchy

**Headquarters**:
Your paired chat workspace or direct message in Slack, Discord, or Telegram where you receive summaries, inspect status, and assign work to teams or teammates.
_Avoid_: Control plane, bot chat, hub

**Team**:
A named roster of teammates coordinated by one leader and addressed as `@name`.
_Avoid_: Group, crew, swarm, bot team

**Leader**:
The teammate in a team responsible for splitting a request into assignments, coordinating teammates, and returning one synthesized summary to headquarters.
_Avoid_: Lead, manager, boss, master bot

**Teammate**:
A named coding agent persona with its own role, model choice, and private memory.
_Avoid_: Friend, bot, worker, member

**Task**:
A tracked unit of work requested from a teammate or team, identified by a number such as `#12`.
_Avoid_: Ticket, job, prompt

**Session**:
A live conversation thread on a runtime where one teammate carries out one or more tasks in a repository.
_Avoid_: Chat, pane, agent instance

**Team run**:
A queued team request whose leader assignments advance under a concurrency limit and can be cancelled or retried individually.
_Avoid_: Group run, pipeline, batch job

## Execution and connection layers

**Chat bridge**:
The Slack app, Discord bot, or Telegram bot connection that links headquarters to your local coordinator.
_Avoid_: Agent bot, channel bot

**Coordinator**:
The local background daemon on your machine that watches active sessions, advances queued team runs, and relays messages between headquarters and the runtime.
_Avoid_: Server, relay, cloud backend

**Runtime**:
The local execution host that launches and supervises teammate sessions on your machine, namely Paseo, Orca, Herdr, or Rex.
_Avoid_: Runtime bot, Orca bot, terminal bot, provider

**Model**:
The large language model and provider chosen to power a teammate, such as Grok, Claude, or Codex.
_Avoid_: Grok bot, Claude bot, Codex bot, engine

**Project notes**:
Shared repository facts passed as read-only context to every new session in the same Git project.
_Avoid_: Shared memory, global prompt
