# 0001. Run bounded monitors in the chat bridge

## Status

Accepted by the owner on 2026-12-31.

## Context

The earlier coordinator policy assigned all recurring checks to runtimes. The owner approved GetTomo polling an explicitly requested deployment or script while other conversations continue. A deployment can outlive an agent turn or remain observable during a runtime outage.

## Decision

The bridge runs a [bounded monitor](../monitors.md) step outside the runtime scan health gate. Core owns recipes and transitions. The home stores deadlines, results and revisions in a separate `monitors.db`. A monitor can justify at most one terminal notice. Delivery belongs to a separate surface. Runtimes retain stall detection, session scheduling and heartbeats. There are no per-task completion nudges.

## Alternatives

Runtime-only polling depends on runtime availability and each runtime's scheduling support. A general cron service would introduce recurring jobs, unrestricted commands and a much larger lifecycle to supervise.

## Consequences

The bridge gains durable polling across restarts and keeps model calls out of checks. It must now bound process execution, protect login and chat credentials, and serialize terminal transitions. Offline time consumes the lifetime. A crash can repeat a check, so owner scripts must tolerate retries. The concurrency cap can delay checks under load.
