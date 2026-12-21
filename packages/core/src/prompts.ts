import type { FriendProfile, GroupConfig } from "./model.ts";

/** Opening context for a friend's own session: its role and its own memory, nobody else's. */
export const briefing = (friend: FriendProfile): string =>
  [
    roleBriefing(friend),
    "",
    "## Your memory (private to you)",
    "",
    memoryEntries(friend.memory).length > 0 ? friend.memory.trim() : "No entries yet.",
  ].join("\n");

/** Identity and role only. Used where the reply turns into work for other friends. */
const roleBriefing = (friend: FriendProfile): string =>
  [`You are ${friend.name}, a friend in the agent-friends CLI.`, "", friend.role.trim()].join("\n");

export const directPrompt = (friend: FriendProfile, request: string): string =>
  [briefing(friend), "", "## Request", "", request].join("\n");

export const ASSIGNMENT_FENCE = "friends-assignments";

export interface RosterEntry {
  readonly name: string;
  readonly preset: string;
  readonly description: string;
}

export const coordinatorPrompt = (
  lead: FriendProfile,
  group: GroupConfig,
  roster: ReadonlyArray<RosterEntry>,
  request: string,
): string =>
  [
    // The lead's memory stays out: its reply becomes instructions sent to other members,
    // so private notes could otherwise be relayed into their sessions.
    roleBriefing(lead),
    "",
    `## Group @${group.name}`,
    "",
    `You coordinate @${group.name}. You may assign work to these members:`,
    "",
    ...(roster.length > 0
      ? roster.map((m) => `- ${m.name} (${m.preset}): ${m.description || "no description"}`)
      : ["- (no other members)"]),
    "",
    "To assign work, end your reply with exactly one fenced block:",
    "",
    "```" + ASSIGNMENT_FENCE,
    '{"assignments":[{"member":"<name>","instructions":"<what to do and report>"}]}',
    "```",
    "",
    "Assign only listed members, at most once each. Leave the block out to answer yourself.",
    "The friends CLI delivers assignments; do not contact members any other way.",
    "Members report their results to the person directly, not to you.",
    "",
    "## Request",
    "",
    request,
  ].join("\n");

/** A delegated task carries the worker's own briefing and the coordinator's instructions only. */
export const delegatedPrompt = (
  worker: FriendProfile,
  coordinator: string,
  group: string,
  instructions: string,
): string =>
  [
    briefing(worker),
    "",
    `## Assignment from ${coordinator} (@${group})`,
    "",
    instructions,
    "",
    "Do this work yourself and report the result. You cannot assign it to anyone else.",
  ].join("\n");

export interface Assignment {
  readonly member: string;
  readonly instructions: string;
}

export type AssignmentParse =
  | { readonly _tag: "None" }
  | { readonly _tag: "Malformed"; readonly reason: string }
  | { readonly _tag: "Found"; readonly assignments: ReadonlyArray<Assignment> };

const FENCE = new RegExp("```" + ASSIGNMENT_FENCE + "[^\\n]*\\n([\\s\\S]*?)```", "g");

/** Reads the last assignment block in a coordinator reply. */
export const parseAssignments = (reply: string): AssignmentParse => {
  const blocks = [...reply.matchAll(FENCE)];
  const last = blocks.at(-1);
  if (last === undefined) return { _tag: "None" };
  let data: unknown;
  try {
    data = JSON.parse(last[1] ?? "");
  } catch {
    return { _tag: "Malformed", reason: "assignment block is not valid JSON" };
  }
  const list =
    typeof data === "object" && data !== null && "assignments" in data
      ? (data as { assignments: unknown }).assignments
      : undefined;
  if (!Array.isArray(list)) {
    return { _tag: "Malformed", reason: 'assignment block needs an "assignments" array' };
  }
  const assignments: Array<Assignment> = [];
  for (const item of list) {
    const member = typeof item === "object" && item !== null ? item.member : undefined;
    const instructions = typeof item === "object" && item !== null ? item.instructions : undefined;
    if (typeof member !== "string" || typeof instructions !== "string" || !instructions.trim()) {
      return {
        _tag: "Malformed",
        reason: 'each assignment needs string "member" and non-empty "instructions"',
      };
    }
    assignments.push({ member: member.trim(), instructions: instructions.trim() });
  }
  return { _tag: "Found", assignments };
};

export const memoryHeader = (name: string): string => `# Memory: ${name}\n\n`;

/** Memory entries are the Markdown list items in MEMORY.md. */
export const memoryEntries = (memory: string): ReadonlyArray<string> =>
  memory
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
