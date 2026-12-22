import { describe, expect, test } from "bun:test";
import {
  draftKeyFor,
  editAskDraft,
  errorMessageFor,
  failAsk,
  filterModels,
  modelProviders,
  nextThreadAction,
  prepareAsk,
  projectSessionThread,
  settleAsk,
  threadTaskIds,
  validateFriendForm,
  validateGroupForm,
  type AskPin,
} from "../client/state";
import type { PanelAgents, PanelThread } from "../shared/contracts";

describe("ask idempotency pin machine", () => {
  test("prepareAsk creates a new pin and reuses requestId for the same trimmed draft", () => {
    const first = prepareAsk(null, "ada", "  ship feature  ", "req-1");
    expect(first.requestId).toBe("req-1");
    expect(first.pin).toEqual({
      key: draftKeyFor("ada", "ship feature"),
      requestId: "req-1",
      unconfirmed: false,
    });

    const retried = prepareAsk(first.pin, "ada", "ship feature\n", "req-2");
    expect(retried.requestId).toBe("req-1");
    expect(retried.pin).toBe(first.pin);

    const changedPrompt = prepareAsk(first.pin, "ada", "different prompt", "req-3");
    expect(changedPrompt.requestId).toBe("req-3");
    expect(changedPrompt.pin.unconfirmed).toBe(false);

    const changedChoice = prepareAsk(first.pin, "max", "ship feature", "req-4");
    expect(changedChoice.requestId).toBe("req-4");
  });

  test("settleAsk marks pin unconfirmed on null, uncertain, or dispatching receipts", () => {
    const pin: AskPin = { key: draftKeyFor("ada", "hi"), requestId: "req-1", unconfirmed: false };

    expect(settleAsk(pin, null)).toEqual({
      pin: { ...pin, unconfirmed: true },
      clearPrompt: false,
    });
    expect(settleAsk(pin, { id: 10, status: "uncertain" })).toEqual({
      pin: { ...pin, unconfirmed: true },
      clearPrompt: false,
    });
    expect(settleAsk(pin, { id: 10, status: "dispatching" })).toEqual({
      pin: { ...pin, unconfirmed: true },
      clearPrompt: false,
    });
    expect(settleAsk(null, null)).toEqual({ pin: null, clearPrompt: false });
  });

  test("settleAsk clears pin and prompt on confirmed receipt", () => {
    const pin: AskPin = { key: draftKeyFor("ada", "hi"), requestId: "req-1", unconfirmed: true };
    expect(settleAsk(pin, { id: 11, status: "queued" })).toEqual({
      pin: null,
      clearPrompt: true,
    });
  });

  test("failAsk marks existing pin unconfirmed and preserves null", () => {
    const pin: AskPin = { key: draftKeyFor("ada", "hi"), requestId: "req-1", unconfirmed: false };
    expect(failAsk(pin)).toEqual({ ...pin, unconfirmed: true });
    expect(failAsk(null)).toBeNull();
  });

  test("editAskDraft preserves matching trimmed draft and clears mismatched draft", () => {
    const pin: AskPin = { key: draftKeyFor("ada", "hello"), requestId: "req-1", unconfirmed: true };
    expect(editAskDraft(pin, "ada", "  hello ")).toBe(pin);
    expect(editAskDraft(pin, "ada", "hello!")).toBeNull();
    expect(editAskDraft(pin, "max", "hello")).toBeNull();
    expect(editAskDraft(null, "ada", "hello")).toBeNull();
  });
});

describe("threadTaskIds", () => {
  test("collects root, turn, non-null worker, and non-null synthesis task IDs", () => {
    expect(threadTaskIds(null)).toEqual(new Set());

    const thread: PanelThread = {
      rootId: 40,
      target: "@core",
      turns: [
        {
          taskId: 41,
          kind: "group",
          friend: "max",
          agentId: "ag-1",
          status: "completed",
          prompt: "Plan",
          reply: "Delegated",
          createdAt: "2026-12-22T08:00:00Z",
          updatedAt: "2026-12-22T08:05:00Z",
          workers: [
            {
              ordinal: 1,
              member: "ada",
              instructions: "Build",
              dependsOn: [],
              status: "completed",
              taskId: 42,
              agentId: "ag-2",
              reply: "Done",
            },
            {
              ordinal: 2,
              member: "lin",
              instructions: "Review",
              dependsOn: ["ada"],
              status: "pending",
              taskId: null,
              agentId: null,
              reply: null,
            },
          ],
          synthesis: {
            taskId: 43,
            friend: "max",
            agentId: "ag-1",
            status: "completed",
            reply: "Summary",
          },
        },
        {
          taskId: 44,
          kind: "followup",
          friend: "max",
          agentId: "ag-1",
          status: "running",
          prompt: "Follow up",
          reply: null,
          createdAt: "2026-12-22T08:06:00Z",
          updatedAt: "2026-12-22T08:06:00Z",
          workers: [],
          synthesis: null,
        },
      ],
    };

    expect(threadTaskIds(thread)).toEqual(new Set([40, 41, 42, 43, 44]));
  });
});

describe("session-row thread projection and toggle", () => {
  const openThread: PanelThread = {
    rootId: 1,
    target: "@core",
    turns: [
      {
        taskId: 1,
        kind: "group",
        friend: "max",
        agentId: "ag-1",
        status: "completed",
        prompt: "Plan",
        reply: "Delegated",
        createdAt: "2026-12-22T08:00:00Z",
        updatedAt: "2026-12-22T08:05:00Z",
        workers: [
          {
            ordinal: 1,
            member: "ada",
            instructions: "Build",
            dependsOn: [],
            status: "completed",
            taskId: 2,
            agentId: "ag-2",
            reply: "Done",
          },
          {
            ordinal: 2,
            member: "lin",
            instructions: "Review",
            dependsOn: ["ada"],
            status: "completed",
            taskId: 3,
            agentId: "ag-3",
            reply: "Reviewed",
          },
        ],
        synthesis: {
          taskId: 5,
          friend: "max",
          agentId: "ag-1",
          status: "completed",
          reply: "Summary",
        },
      },
      {
        taskId: 4,
        kind: "followup",
        friend: "max",
        agentId: "ag-1",
        status: "running",
        prompt: "Follow up",
        reply: null,
        createdAt: "2026-12-22T08:06:00Z",
        updatedAt: "2026-12-22T08:06:00Z",
        workers: [],
        synthesis: null,
      },
    ],
  };

  test("opens clicked task when no thread is open, projects all thread members, and closes on sibling click", () => {
    expect(projectSessionThread(2, null)).toEqual({
      selected: false,
      buttonLabel: "View thread",
      badge: null,
    });
    expect(nextThreadAction(2, null)).toEqual({ kind: "open", taskId: 2 });

    const openIds = threadTaskIds(openThread);
    for (const memberId of [1, 2, 3, 4, 5]) {
      expect(projectSessionThread(memberId, openThread, openIds)).toEqual({
        selected: true,
        buttonLabel: "Hide thread",
        badge: "Thread #1",
      });
    }

    expect(projectSessionThread(9, openThread, openIds)).toEqual({
      selected: false,
      buttonLabel: "View thread",
      badge: null,
    });

    expect(nextThreadAction(3, openThread, openIds)).toEqual({ kind: "close" });
    expect(nextThreadAction(2, openThread, openIds)).toEqual({ kind: "close" });
    expect(nextThreadAction(1, openThread, openIds)).toEqual({ kind: "close" });
    expect(nextThreadAction(9, openThread, openIds)).toEqual({ kind: "open", taskId: 9 });
  });
});

describe("model catalog providers and filtering", () => {
  const providers = ["anthropic", "openai", "google", "opencode"] as const;
  const catalog: PanelAgents["models"] = providers.flatMap((provider, pIdx) =>
    Array.from({ length: 15 }, (_, mIdx) => ({
      id: `${provider}/model-${mIdx + 1}`,
      label: `${provider.toUpperCase()} Model ${mIdx + 1}`,
      isDefault: pIdx === 2 && mIdx === 12,
    })),
  );

  test("modelProviders preserves catalog order without duplicates", () => {
    expect(modelProviders(catalog)).toEqual(["anthropic", "openai", "google", "opencode"]);
    expect(modelProviders([])).toEqual([]);
  });

  test("filterModels caps to 10 by default while prioritizing default and selected models", () => {
    const selectedId = "opencode/model-14";
    const result = filterModels(catalog, {
      provider: "all",
      query: "",
      selectedModel: selectedId,
      showAll: false,
    });

    expect(result.totalFiltered).toBe(60);
    expect(result.hasMore).toBe(true);
    expect(result.visible).toHaveLength(10);
    expect(result.visible.some((m) => m.isDefault)).toBe(true);
    expect(result.visible.some((m) => m.id === selectedId)).toBe(true);
  });

  test("filterModels shows all items when showAll is true", () => {
    const result = filterModels(catalog, {
      provider: "all",
      query: "",
      selectedModel: "",
      showAll: true,
    });

    expect(result.totalFiltered).toBe(60);
    expect(result.hasMore).toBe(false);
    expect(result.visible).toHaveLength(60);
  });

  test("filterModels filters by provider and case-insensitive query", () => {
    const byProvider = filterModels(catalog, {
      provider: "openai",
      query: "",
      selectedModel: "",
      showAll: false,
    });
    expect(byProvider.totalFiltered).toBe(15);
    expect(byProvider.hasMore).toBe(true);
    expect(byProvider.visible).toHaveLength(10);
    expect(byProvider.visible.every((m) => m.id.startsWith("openai/"))).toBe(true);

    const selectedMatch = "opencode/model-14";
    const byQuery = filterModels(catalog, {
      provider: "all",
      query: "MODEL 1",
      selectedModel: selectedMatch,
      showAll: false,
    });
    // Matches model-1 and model-10..model-15 across all 4 providers (7 * 4 = 28)
    expect(byQuery.totalFiltered).toBe(28);
    expect(byQuery.hasMore).toBe(true);
    expect(byQuery.visible).toHaveLength(10);
    expect(byQuery.visible.some((m) => m.isDefault)).toBe(true);
    expect(byQuery.visible.some((m) => m.id === selectedMatch)).toBe(true);

    const byQueryAll = filterModels(catalog, {
      provider: "all",
      query: "MODEL 1",
      selectedModel: selectedMatch,
      showAll: true,
    });
    expect(byQueryAll.totalFiltered).toBe(28);
    expect(byQueryAll.hasMore).toBe(false);
    expect(byQueryAll.visible).toHaveLength(28);
  });
});

describe("form validation", () => {
  const existingFriends = [{ name: "ada" }, { name: "max" }];
  const existingGroups = [{ name: "core" }];

  test("validateFriendForm enforces slug, duplicate check, model ID, and role when editing or custom", () => {
    expect(
      validateFriendForm({
        editingFriend: null,
        name: "lin",
        model: "anthropic/claude-sonnet-4-5",
        preset: "engineer",
        role: "",
        existingFriends,
      }),
    ).toMatchObject({
      nameValid: true,
      duplicateName: false,
      modelValid: true,
      roleMissing: false,
      canSave: true,
    });

    expect(
      validateFriendForm({
        editingFriend: null,
        name: "lin",
        model: "anthropic/claude-sonnet-4-5",
        preset: "custom",
        role: "   ",
        existingFriends,
      }),
    ).toMatchObject({ roleMissing: true, canSave: false });

    expect(
      validateFriendForm({
        editingFriend: null,
        name: "ada",
        model: "anthropic/claude-sonnet-4-5",
        preset: "engineer",
        role: "",
        existingFriends,
      }),
    ).toMatchObject({ duplicateName: true, canSave: false });

    // Editing an existing Friend allows keeping its own name, but rejects clearing role
    expect(
      validateFriendForm({
        editingFriend: "ada",
        name: "ada",
        model: "anthropic/claude-sonnet-4-5",
        preset: "engineer",
        role: "",
        existingFriends,
      }),
    ).toMatchObject({ duplicateName: false, roleMissing: true, canSave: false });

    expect(
      validateFriendForm({
        editingFriend: "ada",
        name: "ada",
        model: "anthropic/claude-sonnet-4-5",
        preset: "engineer",
        role: "Build cleanly",
        existingFriends,
      }),
    ).toMatchObject({ duplicateName: false, roleMissing: false, canSave: true });

    expect(
      validateFriendForm({
        editingFriend: null,
        name: "Bad_Name",
        model: "invalid-model",
        preset: "engineer",
        role: "x",
        existingFriends,
      }),
    ).toMatchObject({ nameValid: false, modelValid: false, canSave: false });
  });

  test("validateGroupForm blocks duplicate names, invalid slugs, missing lead, and empty members", () => {
    expect(
      validateGroupForm({
        name: "ops",
        lead: "max",
        members: ["ada", "max"],
        readableFriends: existingFriends,
        existingGroups,
      }),
    ).toEqual({
      trimmedName: "ops",
      nameValid: true,
      duplicateName: false,
      leadValid: true,
      canCreate: true,
    });

    expect(
      validateGroupForm({
        name: "core",
        lead: "max",
        members: ["ada"],
        readableFriends: existingFriends,
        existingGroups,
      }),
    ).toMatchObject({ duplicateName: true, canCreate: false });

    expect(
      validateGroupForm({
        name: "ops",
        lead: "ghost",
        members: ["ada"],
        readableFriends: existingFriends,
        existingGroups,
      }),
    ).toMatchObject({ leadValid: false, canCreate: false });

    expect(
      validateGroupForm({
        name: "ops",
        lead: "max",
        members: [],
        readableFriends: existingFriends,
        existingGroups,
      }),
    ).toMatchObject({ canCreate: false });

    expect(
      validateGroupForm({
        name: "1bad",
        lead: "max",
        members: ["ada"],
        readableFriends: existingFriends,
        existingGroups,
      }),
    ).toMatchObject({ nameValid: false, canCreate: false });
  });
});

describe("errorMessageFor", () => {
  test("maps each action kind to an accurate error message", () => {
    const cliMsg = "Cannot reach GetTomo. Check the host CLI and reload.";
    const profileMsg = "Profile update unconfirmed. Refresh Agents to check before saving again.";
    const outcomeMsg = "Outcome unconfirmed. Refresh and inspect before sending again.";

    expect(errorMessageFor({ kind: "list" })).toBe(cliMsg);
    expect(errorMessageFor({ kind: "agents" })).toBe(cliMsg);
    expect(errorMessageFor({ kind: "thread", taskId: 1 })).toBe(cliMsg);

    expect(
      errorMessageFor({
        kind: "create-friend",
        name: "ada",
        model: "anthropic/claude-sonnet-4-5",
        description: "",
        role: "",
      }),
    ).toBe(profileMsg);
    expect(
      errorMessageFor({
        kind: "update-friend",
        name: "ada",
        model: "anthropic/claude-sonnet-4-5",
        description: "",
        role: "role",
      }),
    ).toBe(profileMsg);
    expect(
      errorMessageFor({
        kind: "create-group",
        name: "core",
        lead: "max",
        members: ["ada"],
      }),
    ).toBe(profileMsg);

    expect(
      errorMessageFor({
        kind: "ask",
        target: "ada",
        prompt: "hi",
        requestId: "00000000-0000-4000-8000-000000000000",
      }),
    ).toBe(outcomeMsg);
    expect(errorMessageFor({ kind: "collect", taskId: 1 })).toBe(outcomeMsg);
  });
});
