import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const name = z.string().regex(/^@?[a-z][a-z0-9-]{0,31}$/);
const friendName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const taskId = z.number().int().positive();
const modelId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/);

export const friendPreset = z.enum(["manager", "engineer", "custom"]);
export type FriendPreset = z.infer<typeof friendPreset>;

export const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list") }),
  z.object({
    kind: z.literal("ask"),
    target: name,
    prompt: z.string().trim().min(1).max(8000),
    requestId: z.string().uuid(),
  }),
  z.object({ kind: z.literal("collect"), taskId }),
  z.object({ kind: z.literal("thread"), taskId }),
  z.object({ kind: z.literal("agents") }),
  z.object({
    kind: z.literal("create-friend"),
    name: friendName,
    model: modelId,
    preset: z.enum(["manager", "engineer"]).optional(),
    description: z.string().max(2000),
    role: z.string().max(32000),
  }),
  z.object({
    kind: z.literal("update-friend"),
    name: friendName,
    model: modelId,
    description: z.string().max(2000),
    role: z.string().max(32000),
  }),
  z.object({
    kind: z.literal("create-group"),
    name: friendName,
    lead: friendName,
    members: z.array(friendName).min(1),
  }),
]);
export type Action = z.infer<typeof action>;

const threadWorker = z.object({
  ordinal: z.number().int().positive(),
  member: z.string().min(1),
  instructions: z.string(),
  dependsOn: z.array(z.string()),
  status: z.string(),
  taskId: taskId.nullable(),
  agentId: z.string().min(1).nullable(),
  reply: z.string().nullable(),
});

const threadSynthesis = z.object({
  taskId,
  friend: friendName,
  agentId: z.string().min(1),
  status: z.string(),
  reply: z.string().nullable(),
});

const threadTurn = z.object({
  taskId,
  kind: z.enum(["direct", "group", "followup", "attached"]),
  friend: friendName,
  agentId: z.string().min(1),
  status: z.string(),
  prompt: z.string(),
  reply: z.string().nullable(),
  workers: z.array(threadWorker),
  synthesis: threadSynthesis.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const thread = z.object({
  rootId: taskId,
  target: name,
  turns: z.array(threadTurn),
});

const agents = z.object({
  models: z.array(
    z.object({
      id: modelId,
      label: z.string(),
      isDefault: z.boolean(),
    }),
  ),
  friends: z.array(
    z.object({
      name: z.string().min(1),
      preset: friendPreset,
      model: z.string(),
      description: z.string(),
      role: z.string(),
      readable: z.boolean(),
    }),
  ),
  groups: z.array(
    z.object({
      name: z.string().min(1),
      lead: z.string(),
      members: z.array(z.string()),
      readable: z.boolean(),
    }),
  ),
});

export const snapshot = z.object({
  targets: z.array(z.object({ name, detail: z.string() })),
  sessions: z.array(
    z.object({
      agentId: z.string().min(1),
      taskId,
      friend: friendName,
      status: z.string(),
      taskStatus: z.string(),
      canCollect: z.boolean(),
    }),
  ),
  receipt: z.object({ id: taskId, status: z.string() }).nullable(),
  thread: thread.optional(),
  agents: agents.optional(),
});

export const response = snapshot.extend({ requestId: z.string().uuid() });
export type PanelData = z.infer<typeof response>;
export type PanelThread = z.infer<typeof thread>;
export type PanelAgents = z.infer<typeof agents>;

export function isValidFriendSlug(value: string): boolean {
  return friendName.safeParse(value).success;
}

export function isValidModelId(value: string): boolean {
  return modelId.safeParse(value).success;
}

export const panelRpc = defineRpc({
  name: "friends.workspace",
  input: z.object({ workspaceId: z.string().min(1), action }),
  output: response,
});
