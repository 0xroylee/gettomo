# @gettomo/sdk

Zero-dependency TypeScript client and stateless messenger helpers for driving [GetTomo](https://github.com/0xroylee/gettomo) sessions across Paseo, Orca, Herdr, and Rex over one persistent `gettomo rpc` stdio pipe.

Runs on Node.js 20+ and Bun 1.4.4+ with `gettomo` installed on `PATH`.

## Quick start

```ts
import {
  createTomoClient,
  extractTurnAnswer,
  renderTurnChecklist,
  sanitizeThreadContext,
  splitMessage,
} from "@gettomo/sdk";

const tomo = createTomoClient({ cwd: process.cwd() });
try {
  const catalog = await tomo.catalog();
  void catalog;

  let turn = await tomo.ask({
    target: "@engineering",
    prompt: "Have max summarize the test scripts in package.json.",
    requestId: "msg-101",
    threadContext: sanitizeThreadContext([
      { author: "owner", ts: "1700000000", text: "Checking CI commands." },
    ]),
    wait: false,
  });

  console.log(renderTurnChecklist(turn));

  turn = await tomo.resume({
    taskId: turn.task.id,
    wait: true,
    timeoutMs: 120_000,
  });

  for (const chunk of splitMessage(extractTurnAnswer(turn), 2000)) {
    console.log(chunk);
  }
} finally {
  await tomo.close();
}
```

## Client methods

- `catalog()`: list active host ID, ready models, teammates, and `@teams`.
- `ask(params)`: start a read-only turn with idempotent `requestId` and optional `threadContext`.
- `resume(params)`: omit `prompt` to collect or advance a turn; pass `prompt` and `requestId` to continue the session.
- `thread(taskId)`: read structured conversation turns, worker reports, and synthesis.
- `stop(taskId)`: cancel unsent `@team` assignments on an active turn.
- `close()` / `[Symbol.asyncDispose]()`: drain queued calls and close the `gettomo rpc` worker.

`[Symbol.asyncDispose]` is attached at runtime when `Symbol.asyncDispose` exists. Published ES2022 declarations expose `close(): Promise<void>`, so strict `lib: ["ES2022"]` consumers need no additional lib flags.
