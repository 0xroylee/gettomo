# SDK 0.3 acceptance criteria

A TypeScript developer installs the local CLI and SDK, defines a leader and two teammates in code, then gives them one goal. Replay the README against both packaged entry points in an empty project under Node and Bun. With a scripted leader assigning both teammates, each contributes once and the process exits with one synthesized report.

- Share named profiles and teams with the CLI. Reject conflicts without overwriting saved settings. Preflight definitions and make retries safe after interrupted provisioning.
- Resolve a new model from the agent, client or a single ready default. Keep saved bindings when no override is requested.
- Let the leader delegate using the existing queue. Respect host, checkout, read-only access, deadlines, concurrency, delivery receipts and cancellation. Keep incomplete replies distinct from successful ones.
- Replace public SDK 0.2 factories and workflow helpers with agent, team, run and model resources. Preserve CLI commands, recorded work, wire compatibility and dependency-free Node and Bun support.
