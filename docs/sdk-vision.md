# GetTomo SDK model and direction

GetTomo CLI 0.4.0 and SDK 0.2.0 let a TypeScript app run local coding agents and collect their replies through `gettomo rpc`. Start with the [SDK guide](sdk.md) to connect a runtime and run a review.

## Space and workflow model

- A **Space** pairs a checkout with a specific runtime host. Each Space scopes its Threads, operations, request IDs, and briefings. Spaces can share reusable Bot definitions and use the checkout’s [existing project notes](configuration.md#share-project-notes).
- A **Bot** is a reusable preset or custom role with a model and optional description.
- A **Thread** is one Bot working in one Space with independent history. The runtime owns the underlying sessions.
- A **Thread Group** collects Threads for a workflow. A group can include two Threads for the same Bot. Keep stable Thread IDs and request IDs to recover each step.
- A **Goal** is an optional objective with an optional external reference, such as an issue URL. It tracks each operation’s latest status in memory and derives progress counts.

The [legacy client](../packages/sdk/README.md#legacy-client) can ask existing teammates and leader-led teams. Its `client.thread(taskId)` returns the conversation aggregate, including worker reports and synthesis.

## Test coverage workflow

The [parallel review example](../packages/sdk/README.md#run-a-space-workflow) reviews unit and integration coverage in separate Threads and summarizes both reviews once they complete. The app chooses the model and a durable run ID. It can reuse the workflow in a Space connected to another checkout or runtime host.

Creating Threads and composing steps sends no prompts. The app starts the workflow by calling the composed function and owns its conditions, scheduling, and durable progress. The SDK returns typed updates with operation IDs, statuses, and results or blockers. The runtime handles the blockers it can resolve, and the verified owner handles permission decisions.

Save each operation ID and reopen the same Space to resume it after a restart. If the app exits before receiving the ID, repeat the ask with the same Thread, request ID, and exact prompt. Keep completed steps and collect pending ones before starting any dependent step.

## Slack

The [built-in Slack bridge](slack.md#suggestions-and-daily-briefings) can send the paired owner a daily briefing scoped to the entire GetTomo home or to one Space. An app can call `space.briefing()` for each Space and combine the results.

For an existing Slack bot, the [listener example](../examples/slack.ts) maps a verified DM’s root timestamp to a Thread and each message timestamp to a request ID. Persist the route and original prompt for retries, then use the operation ID to collect updates and deduplicate replies. Send permission decisions to the verified owner through the runtime.

See the [Focus-Shield design](focus-shield.md) for planned notification and opt-in peer review behavior.
