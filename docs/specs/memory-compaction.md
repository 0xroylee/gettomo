# Local memory compaction

[Issue #51](https://github.com/0xroylee/gettomo/issues/51) gives the local owner control over the contents of a teammate’s memory. The [CLI walkthrough](../configuration.md#clean-up-teammate-memory) covers the public interface.

## Acceptance

1. A preview shows each proposed deletion and its reason. Default and explicit dry runs leave the file untouched. Only an explicit calendar cutoff makes a unique dated entry eligible for age-based removal.
2. For identical dated text, retain the last occurrence among entries that survive the cutoff. Preserve the order, content and line endings of retained lines. Leave undated notes alone.
3. Require explicit approval of the reviewed input and policy. Changing the teammate, home, source bytes or cutoff invalidates that approval. Applying an old code after a successful change must never delete additional entries.
4. Revalidate the file under the profile lock and replace it atomically with a private file. A competing GetTomo memory write must survive or return an explicit error. Refuse unsafe or unreadable files without rewriting them.
5. Exercise these guarantees through the installed CLI with an isolated home. Inspect file bytes and permissions before and after each operation.

Compaction has no scheduled mode and adds no SDK, chat or MCP write permission. It does not infer that a fact is obsolete from its meaning.
