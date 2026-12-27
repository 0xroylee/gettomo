# Slack dogfood pilot

Use the published CLI 0.5.0 and SDK 0.3.0 from a standalone Bun application. Use a dedicated Slack Socket Mode app and an isolated GetTomo home. A verified owner sends a top-level investigation request. The app saves it locally before acknowledging receipt, gives one goal to Alex, and posts only the finished run's result in the same DM thread. Max investigates and Luna independently checks the evidence when delegated.

1. A scripted owner message about stale SDK imports produces one run with two assignments and one synthesis. A plan alone cannot count as a completed investigation.
2. Ignore unrelated users, bots, edits, shared contexts and thread replies. Deduplicate Slack redeliveries. Recover with the same goal and key after a crash or resume the known run ID. Hold an ambiguous Slack post for reconciliation instead of sending it twice.
3. Save case and run IDs, team task references, status changes, versions, time and delivery evidence locally. Retain the goal only until the run ID is durable. Never copy full agent transcripts or credentials to the case log.
4. Accept resolved, incorrect or needs-follow-up feedback only for the owner's delivered case. Provide a daily summary of outcomes, latency, interventions and duplicates.
5. Replay through installed packages with simulated Slack and a scripted runtime. Live human DM, real provider quality and real Slack delivery require separate authorization.

No changes to CLI or SDK contracts, automatic approvals, ambient investigations, publishing, or changes to the production bridge are planned.
