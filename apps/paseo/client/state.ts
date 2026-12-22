import {
  isValidFriendSlug,
  isValidModelId,
  type Action,
  type FriendPreset,
  type PanelAgents,
  type PanelThread,
} from "../shared/contracts";

export interface AskPin {
  key: string;
  requestId: string;
  unconfirmed: boolean;
}

export function draftKeyFor(choice: string, prompt: string): string {
  return `${choice}\0${prompt.trim()}`;
}

export function prepareAsk(
  pin: AskPin | null,
  choice: string,
  prompt: string,
  fallbackRequestId: string,
): { pin: AskPin; requestId: string } {
  const key = draftKeyFor(choice, prompt);
  if (pin && pin.key === key) {
    return { pin, requestId: pin.requestId };
  }
  const nextPin: AskPin = {
    key,
    requestId: fallbackRequestId,
    unconfirmed: false,
  };
  return { pin: nextPin, requestId: nextPin.requestId };
}

export function settleAsk(
  pin: AskPin | null,
  receipt: { id: number; status: string } | null,
): { pin: AskPin | null; clearPrompt: boolean } {
  if (receipt === null || receipt.status === "uncertain" || receipt.status === "dispatching") {
    return {
      pin: pin ? { ...pin, unconfirmed: true } : null,
      clearPrompt: false,
    };
  }
  return { pin: null, clearPrompt: true };
}

export function failAsk(pin: AskPin | null): AskPin | null {
  return pin ? { ...pin, unconfirmed: true } : null;
}

export function editAskDraft(pin: AskPin | null, choice: string, prompt: string): AskPin | null {
  if (!pin) return null;
  return pin.key === draftKeyFor(choice, prompt) ? pin : null;
}

export function threadTaskIds(thread: PanelThread | null): Set<number> {
  const ids = new Set<number>();
  if (!thread) return ids;
  ids.add(thread.rootId);
  for (const turn of thread.turns) {
    ids.add(turn.taskId);
    for (const worker of turn.workers) {
      if (worker.taskId !== null) ids.add(worker.taskId);
    }
    if (turn.synthesis !== null) {
      ids.add(turn.synthesis.taskId);
    }
  }
  return ids;
}

export function projectSessionThread(
  taskId: number,
  openThread: PanelThread | null,
  openIds?: ReadonlySet<number>,
): {
  readonly selected: boolean;
  readonly buttonLabel: "View thread" | "Hide thread";
  readonly badge: string | null;
} {
  const ids = openIds ?? threadTaskIds(openThread);
  if (openThread !== null && ids.has(taskId)) {
    return {
      selected: true,
      buttonLabel: "Hide thread",
      badge: `Thread #${openThread.rootId}`,
    };
  }
  return {
    selected: false,
    buttonLabel: "View thread",
    badge: null,
  };
}

export function nextThreadAction(
  clickedTaskId: number,
  openThread: PanelThread | null,
  openIds?: ReadonlySet<number>,
): { readonly kind: "close" } | { readonly kind: "open"; readonly taskId: number } {
  const ids = openIds ?? threadTaskIds(openThread);
  if (openThread !== null && ids.has(clickedTaskId)) {
    return { kind: "close" };
  }
  return { kind: "open", taskId: clickedTaskId };
}

export function defaultModelId(agents: PanelAgents | undefined | null): string {
  return agents?.models.find((m) => m.isDefault)?.id ?? agents?.models[0]?.id ?? "";
}

export function modelProviders(models: PanelAgents["models"]): string[] {
  const seen = new Set<string>();
  const providers: string[] = [];
  for (const model of models) {
    const provider = model.id.split("/")[0];
    if (provider && !seen.has(provider)) {
      seen.add(provider);
      providers.push(provider);
    }
  }
  return providers;
}

const DEFAULT_VISIBLE_MODELS = 10;

export function filterModels(
  models: PanelAgents["models"],
  options: {
    provider: string;
    query: string;
    selectedModel: string;
    showAll: boolean;
  },
): {
  visible: PanelAgents["models"];
  totalFiltered: number;
  hasMore: boolean;
} {
  const query = options.query.trim().toLowerCase();
  const filtered = models.filter((m) => {
    if (options.provider !== "all" && !m.id.startsWith(`${options.provider}/`)) {
      return false;
    }
    if (!query) return true;
    return m.id.toLowerCase().includes(query) || m.label.toLowerCase().includes(query);
  });

  if (!options.showAll && filtered.length > DEFAULT_VISIBLE_MODELS) {
    const priority: PanelAgents["models"] = [];
    const rest: PanelAgents["models"] = [];
    for (const model of filtered) {
      if (model.isDefault || (options.selectedModel !== "" && model.id === options.selectedModel)) {
        priority.push(model);
      } else {
        rest.push(model);
      }
    }
    return {
      visible: [...priority, ...rest].slice(0, DEFAULT_VISIBLE_MODELS),
      totalFiltered: filtered.length,
      hasMore: true,
    };
  }

  return {
    visible: filtered,
    totalFiltered: filtered.length,
    hasMore: false,
  };
}

export interface FriendFormValidation {
  trimmedName: string;
  trimmedModel: string;
  nameValid: boolean;
  duplicateName: boolean;
  modelValid: boolean;
  roleMissing: boolean;
  canSave: boolean;
}

export function validateFriendForm(input: {
  editingFriend: string | null;
  name: string;
  model: string;
  preset: FriendPreset;
  role: string;
  existingFriends: ReadonlyArray<{ name: string }>;
}): FriendFormValidation {
  const trimmedName = input.name.trim();
  const trimmedModel = input.model.trim();
  const nameValid = isValidFriendSlug(trimmedName);
  const duplicateName =
    !input.editingFriend && input.existingFriends.some((f) => f.name === trimmedName);
  const modelValid = isValidModelId(trimmedModel);
  const roleMissing =
    (input.editingFriend !== null || input.preset === "custom") && !input.role.trim().length;
  const canSave = nameValid && !duplicateName && modelValid && !roleMissing;
  return {
    trimmedName,
    trimmedModel,
    nameValid,
    duplicateName,
    modelValid,
    roleMissing,
    canSave,
  };
}

export interface GroupFormValidation {
  trimmedName: string;
  nameValid: boolean;
  duplicateName: boolean;
  leadValid: boolean;
  canCreate: boolean;
}

export function validateGroupForm(input: {
  name: string;
  lead: string;
  members: ReadonlyArray<string>;
  readableFriends: ReadonlyArray<{ name: string }>;
  existingGroups: ReadonlyArray<{ name: string }>;
}): GroupFormValidation {
  const trimmedName = input.name.trim();
  const nameValid = isValidFriendSlug(trimmedName);
  const duplicateName = input.existingGroups.some((g) => g.name === trimmedName);
  const leadValid = input.readableFriends.some((f) => f.name === input.lead);
  const canCreate = nameValid && !duplicateName && leadValid && input.members.length > 0;
  return {
    trimmedName,
    nameValid,
    duplicateName,
    leadValid,
    canCreate,
  };
}

export function errorMessageFor(action: Action): string {
  switch (action.kind) {
    case "list":
    case "agents":
    case "thread":
      return "Cannot reach GetTomo. Check the host CLI and reload.";
    case "create-friend":
    case "update-friend":
    case "create-group":
      return "Profile update unconfirmed. Refresh Agents to check before saving again.";
    case "ask":
    case "collect":
      return "Outcome unconfirmed. Refresh and inspect before sending again.";
  }
}
