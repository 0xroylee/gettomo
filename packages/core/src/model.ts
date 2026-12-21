/** Domain records shared by core, adapters and the CLI. All plain data. */

export const presetIds = ["manager", "engineer"] as const;
export type PresetId = (typeof presetIds)[number];
export type FriendPreset = PresetId | "custom";

export interface FriendConfig {
  readonly name: string;
  readonly preset: FriendPreset;
  /** `provider/model`, for example `claude/claude-opus-5-5`. Applies to new sessions only. */
  readonly model: string;
  readonly description: string;
  readonly createdAt: string;
}

export interface FriendProfile extends FriendConfig {
  readonly role: string;
  readonly memory: string;
}

export interface FriendPaths {
  readonly dir: string;
  readonly config: string;
  readonly role: string;
  readonly memory: string;
}

/** A friend or group whose files could not be read. The files are left untouched. */
export interface Unreadable {
  readonly _tag: "Unreadable";
  readonly name: string;
  readonly problem: string;
}

export type FriendEntry = { readonly _tag: "Readable"; readonly friend: FriendConfig } | Unreadable;

export interface GroupConfig {
  readonly name: string;
  readonly lead: string;
  readonly members: ReadonlyArray<string>;
  readonly createdAt: string;
}

export type GroupEntry = { readonly _tag: "Readable"; readonly group: GroupConfig } | Unreadable;

export const taskKinds = [
  "direct",
  "group",
  "delegated",
  "followup",
  "attached",
  "synthesis",
] as const;
export type TaskKind = (typeof taskKinds)[number];

export const taskStatuses = [
  "dispatching",
  "running",
  "completed",
  "failed",
  "uncertain",
  "needs-attention",
] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export type SessionMode = "new" | "existing";

/**
 * Chosen once, by the local user, when a session starts. Every later turn must request
 * the same access. Only a local CLI flag can ask for `edit`, never a prompt or chat message.
 */
export type SessionAccess = "read-only" | "edit";

/** Where an editable session changes files: a dedicated Git worktree created from `base`. */
export interface Workspace {
  readonly path: string;
  /** Full commit ID the worktree started from. */
  readonly base: string;
  /** The checkout whose repository owns the worktree. It is never modified. */
  readonly source: string;
}

export interface Task {
  readonly id: number;
  readonly kind: TaskKind;
  /** A friend name, or `@group` for group requests and their follow-ups. */
  readonly target: string;
  /** The friend whose session runs this task. */
  readonly friend: string;
  readonly parentId: number | null;
  readonly prompt: string;
  readonly status: TaskStatus;
  readonly agentId: string;
  /** Identity of the runtime host that owns the session; continuations refuse any other host. */
  readonly host: string;
  readonly sessionMode: SessionMode;
  readonly requestScope: string;
  readonly requestId: string;
  readonly result: string | null;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A task row that failed validation. Work on it is blocked until it is repaired. */
export interface UnreadableTask {
  readonly _tag: "UnreadableTask";
  readonly id: number;
  readonly problem: string;
}

export type TaskEntry = { readonly _tag: "Task"; readonly task: Task } | UnreadableTask;

export const receiptStatuses = ["sending", "delivered", "failed", "uncertain"] as const;
export type ReceiptStatus = (typeof receiptStatuses)[number];

export interface DeliveryReceipt {
  readonly requestScope: string;
  readonly requestId: string;
  readonly taskId: number;
  readonly status: ReceiptStatus;
  readonly agentId: string;
  readonly messageId: string;
  readonly attempts: number;
  readonly detail: string | null;
  readonly updatedAt: string;
}

/** Safe directory projection. Session discovery never reads transcripts. */
export interface LiveSession {
  readonly agentId: string;
  readonly model: string | null;
  readonly title: string;
  readonly cwd: string;
  readonly status: "idle" | "closed" | "running" | "permission" | "error" | "unavailable";
  readonly updatedAt: string;
  readonly attention: boolean;
  /** Present only for editable sessions. */
  readonly workspace?: Workspace | undefined;
}

/** A transition requiring attention in the current watch. Contains no prompt or tool arguments. */
export interface Blocker {
  readonly agent: string;
  readonly host: string;
  readonly friend: string;
  readonly task: number;
  readonly kind: "permission" | "error" | "unavailable" | "blocked" | "stalled";
  readonly message: string;
  readonly at: number;
}

export interface SessionLink {
  readonly agentId: string;
  readonly host: string;
  readonly friend: string;
  readonly model: string;
  readonly taskId: number | null;
  readonly origin: "created" | "linked";
  readonly createdAt: string;
}

export interface Decision {
  readonly taskId: number;
  readonly ordinal: number;
  readonly coordinator: string;
  readonly member: string;
  readonly instructions: string;
  readonly outcome: "assigned" | "rejected";
  readonly reason: string | null;
  readonly childTaskId: number | null;
  readonly createdAt: string;
}

export interface ProviderModel {
  readonly id: string;
  readonly label: string;
  readonly isDefault: boolean;
  readonly aliases: ReadonlyArray<string>;
}

export interface ProviderInfo {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly models: ReadonlyArray<ProviderModel>;
}

export interface ModelRef {
  readonly provider: string;
  readonly model: string;
}

const NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** Returns a problem description, or null when the name is valid. */
export const nameProblem = (kind: "friend" | "group", name: string): string | null =>
  NAME.test(name)
    ? null
    : `invalid ${kind} name "${name}": use 1-32 lowercase letters, digits or hyphens, starting with a letter`;

/** Splits `provider/model` at the first slash; model IDs may contain further slashes. */
export const parseModelRef = (value: string): ModelRef | null => {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1 || /\s/.test(value)) return null;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
};

export const formatModelRef = (ref: ModelRef): string => `${ref.provider}/${ref.model}`;

export const isGroupTarget = (target: string): boolean => target.startsWith("@");
