import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const name = z.string().regex(/^@?[a-z][a-z0-9-]{0,31}$/);
const taskId = z.number().int().positive();
export const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list") }),
  z.object({
    kind: z.literal("ask"),
    target: name,
    prompt: z.string().trim().min(1).max(8000),
    requestId: z.string().uuid(),
  }),
  z.object({ kind: z.literal("collect"), taskId }),
]);
export type Action = z.infer<typeof action>;
export const snapshot = z.object({
  targets: z.array(z.object({ name, detail: z.string() })),
  sessions: z.array(
    z.object({
      agentId: z.string().min(1),
      taskId,
      friend: name,
      status: z.string(),
      taskStatus: z.string(),
      canCollect: z.boolean(),
    }),
  ),
  receipt: z.object({ id: taskId, status: z.string() }).nullable(),
});
export const response = snapshot.extend({ requestId: z.string().uuid() });
export type PanelData = z.infer<typeof response>;
export const panelRpc = defineRpc({
  name: "friends.workspace",
  input: z.object({ workspaceId: z.string().min(1), action }),
  output: response,
});
