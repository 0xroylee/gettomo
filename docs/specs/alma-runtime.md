# Alma runtime

A teammate can answer a question about a trusted local project in an Alma chat. The owner can close GetTomo, collect the answer and ask a follow-up in the same conversation. GetTomo remains responsible for team assignments, prompts, receipts and retries.

## Acceptance

- Selecting `alma` in setup persists the choice. The model list uses available Alma providers and the SDK accepts the same runtime name. Existing runtime defaults remain unchanged.
- A fresh ask uses an existing Alma project matching the working directory. A missing or ambiguous match must stop the request. Keep the prompt out of command arguments and diagnostics.
- Only GetTomo-managed threads on the selected local host are eligible. Record the thread binding before sending. Set Alma’s native read-only flag and request only read tools on every turn. Verify the thread settings before sending. Refuse `--edit` before dispatch.
- Restarting GetTomo and repeating a request ID cannot send the same work twice. A timeout allows collection. A lost acknowledgement requires reconciliation before trusting a reply. Never automatically resend an ambiguous dispatch.
- A follow-up must belong to the same thread, workspace, model and verified history. Refuse a known busy thread or changed history. Never treat a steered message, stale reply or unrelated assistant message as a successful answer.

## Verification

Drive the built CLI with an isolated GetTomo home and a local Alma fixture. Exercise setup, model discovery, ask, collection after a restart, replay and resume. Check negative cases at the point where a prompt would leave GetTomo. Check SDK choice parity and run the repository checks.

## Boundaries

This release covers native local Alma conversations. Editing, approving tools, attaching arbitrary Alma chats, simultaneous writers, remote servers, and managing Herdr panes are outside this scope. Use a trusted Alma installation and reserve the managed chats for GetTomo. The host controls the provider, plugins and filesystem permissions.
