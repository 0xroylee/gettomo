# GetTomo SDK model

[Start with the team example](sdk.md). A TypeScript application defines teammates, selects a leader and gives the team one goal. The CLI and SDK share profiles and teams in one GetTomo home.

- An **agent** is a named teammate with a role, model, description and private memory.
- A **team** has one leader. The leader sees teammate descriptions, decides assignments and receives verified results for synthesis.
- A **run** records a goal, the team and its checkout, runtime and host. The SDK and coordinator daemon use the same queue and delivery receipts. A run can be inspected and resumed after the application exits.
- A **task** is one turn, including the leader's plan, a delegated turn or the final report. Its status describes that turn. Use the run status to decide when to publish an answer.

An application can also ask individual agents in independent conversations. GetTomo scopes these by checkout, runtime, host and thread. Apps own higher-level scheduling, user authorization and message delivery. See the [Slack listener](../examples/slack.ts) and [migration guide](sdk.md#migrate-from-sdk-02).
