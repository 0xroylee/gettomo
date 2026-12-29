# Deliver one Board task with GetTomo

A developer installs the optional vercel-factory plugin and runs it locally on Paseo or Orca without a chat account. The CLI, read-only SDK, and existing chat plugins keep their current interfaces.

1. Claim one ready task that a trusted owner explicitly assigned to the worker. Use the configured repository, builder, reviewer, and checks. Keep approval local.
2. Record the task binding before dispatch. Isolate edits in a verified worktree. Check the candidate before a different session reviews the exact change. On failure, report a blocker and prevent publication.
3. Show the owner the tested change and a local command to approve it. A changed task, destination, base, checks, or candidate invalidates approval. Never merge or deploy.
4. Recover the same work after interruption. Stop further writes on lost ownership. Verify the PR and return its link to the original Board thread once.

Run the installed CLI against a trusted test repository on each runtime. Reproduce a failing test, fix it, and verify it passes. Restart before approval and after GitHub creates the PR. Require one implementation, one PR at the reviewed tree, one result, and an unchanged original checkout. No Caffeine or hosted Eve deployment is required.

T3 Code, automatic follow-up, and benchmark infrastructure are outside this release. Retire Caffeine only after both live trials and consumer migration.
