# GetTomo

GetTomo coordinates local coding agents from your terminal or chat. [Follow a request through a team](docs/concepts.md) to see these terms in context.

## Coordination hierarchy

**Headquarters**:
Your paired chat workspace or direct message in Slack, Discord, or Telegram where you direct teams and teammates, inspect status, and receive synthesized summaries.
_Avoid_: Control plane, bot chat, hub

**Team**:
A named roster of teammates managed by one leader and addressed as `@name`.
_Avoid_: Group, crew, swarm, bot team

**Leader**:
The teammate in a team responsible for splitting a request into assignments, routing work across teammates, and returning one summary to your terminal or chat.
_Avoid_: Lead, boss, master bot, coordinator

**Teammate**:
A named coding agent persona with its own role, model choice, and private memory.
_Avoid_: Friend, bot, worker, member

**Task**:
A tracked unit of work requested from a teammate or team, identified by a number such as `#12`.
_Avoid_: Ticket, job, prompt

**Monitor**:
An owner-requested check such as `#m1` that the chat bridge repeats without a model until a terminal result or deadline.
_Avoid_: Watch, heartbeat

**Session**:
A live conversation thread on a runtime where one teammate carries out one or more tasks in a repository.
_Avoid_: Chat, pane, agent instance

**Team run**:
A queued team request whose leader assignments advance under a concurrency limit and can be cancelled or retried individually.
_Avoid_: Group run, pipeline, batch job

## Execution and connection layers

**Chat bridge**:
The paired Slack app, Discord bot, or Telegram bot connection and its local GetTomo listener that link headquarters to your teams and teammates.
_Avoid_: Agent bot, channel bot, GetTomo coordinator, cloud relay

**Runtime**:
The local execution host that launches, coordinates, and supervises teammate sessions on your machine, such as Paseo, Orca, Herdr or Rex. See [runtime support](docs/concepts.md#where-the-work-runs).
_Avoid_: Runtime bot, Orca bot, terminal bot, provider, GetTomo coordinator

**Model**:
The large language model and provider chosen to power a teammate, such as Grok, Claude, or Codex.
_Avoid_: Grok bot, Claude bot, Codex bot, engine

**Project notes**:
Shared repository facts passed as read-only context to every new session in the same Git project.
_Avoid_: Shared memory, global prompt
