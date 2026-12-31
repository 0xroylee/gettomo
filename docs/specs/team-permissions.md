# Local team edit permissions

Owners can authorize the workers of one fresh local team request to edit files. A leader delegates the work, while the owner controls the grant. See [#185](https://github.com/0xroylee/gettomo/issues/185).

- A local `ask @team --edit-workers` requests read-only access for the leader. Each new delegated session edits its own Git worktree. Dependencies pass reports. They never merge changes.
- Keep the original grant in the internal receipt. Require the same flag and original leader directory when collecting assignments. A changed flag, a read-only request, or an unrelated session must never grant edit access on replay.
- Chat, RPC, MCP, routing, background runs, and ordinary asks have no worker edit grant. A fresh follow-up cannot inherit one.
- A private Paseo configuration may select exact modes per provider. Confirm the mode with the local daemon before creating a new editable session. Preserve existing Codex behavior. Reject invalid configuration or unsupported selections.
- Verify through the built CLI with fixture daemons, an actual Git repository, and recorded mode IDs, task IDs and worker directories. Cover wrong-directory collection, changed flags, read-only teammates, duplicate requests and unavailable provider modes. Check private configuration round trips and malformed files at the storage boundary.

Automatic publication, a shared writable checkout, and blanket permission changes for existing sessions are outside this change.
