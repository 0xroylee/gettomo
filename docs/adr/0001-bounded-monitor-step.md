# 0001. Run bounded monitors in the chat bridge

## Status

Accepted by the owner on 2026-12-31.

## Context

The earlier coordinator policy assigned all recurring checks to runtimes. The owner approved GetTomo polling an explicitly requested deployment or script while other conversations continue. A deployment can outlive an agent turn or remain observable during a runtime outage.

## Decision

The bridge runs a [bounded monitor](../monitors.md) step outside the runtime scan health gate. Core owns recipes and transitions. The home stores deadlines, results, revisions and the last issued monitor ID in a separate `monitors.db`. Each insert advances the ID counter in the same transaction so a removed monitor’s ID cannot be reassigned. A monitor can justify at most one terminal notice. Delivery belongs to a separate surface. Runtimes retain stall detection, session scheduling and heartbeats. There are no per-task completion nudges.

## Alternatives

Runtime-only polling depends on runtime availability and each runtime's scheduling support. A general cron service would introduce recurring jobs, unrestricted commands and a much larger lifecycle to supervise.

## Consequences

The bridge gains durable polling across restarts and keeps model calls out of checks. It must now bound process execution, protect login and chat credentials, and serialize terminal transitions. Offline time consumes the lifetime. The concurrency cap can delay checks under load.

GetTomo guarantees at most one check per monitor within a running bridge. Only elapsed time clears the per-ID launch gate, even if a row temporarily disappears from discovery. If the bridge is abruptly killed, GetTomo does not stop a check left behind or enforce its timeout. That check may overlap one rerun after restart. Checks must therefore be read-only and safe to repeat.
