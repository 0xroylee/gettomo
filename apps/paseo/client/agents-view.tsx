import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import type { Action, FriendPreset, PanelAgents } from "../shared/contracts";
import { filterModels, modelProviders, validateFriendForm, validateGroupForm } from "./state";
import { Chip, PanelButton, type Palette, type TypeScale } from "./ui";

const PRESETS: readonly FriendPreset[] = ["engineer", "manager", "custom"];

export interface AgentsViewProps {
  agentsData: PanelAgents | null;
  colors: Palette;
  scale: TypeScale;
  compact: boolean;
  busy: boolean;
  editingFriend: string | null;
  friendFormOpen: boolean;
  friendName: string;
  friendModel: string;
  friendPreset: FriendPreset;
  friendDescription: string;
  friendRole: string;
  groupFormOpen: boolean;
  groupName: string;
  groupLead: string;
  groupMembers: string[];
  onSetFriendName: (value: string) => void;
  onSetFriendModel: (value: string) => void;
  onSetFriendPreset: (value: FriendPreset) => void;
  onSetFriendDescription: (value: string) => void;
  onSetFriendRole: (value: string) => void;
  onOpenNewFriend: () => void;
  onCancelFriendForm: () => void;
  onEditFriend: (friend: PanelAgents["friends"][number]) => void;
  onSetGroupFormOpen: (open: boolean) => void;
  onSetGroupName: (value: string) => void;
  onSetGroupLead: (value: string) => void;
  onToggleGroupMember: (member: string) => void;
  onCancelGroupForm: () => void;
  onSubmitAction: (action: Action) => void;
}

export function AgentsView({
  agentsData,
  colors,
  scale,
  compact,
  busy,
  editingFriend,
  friendFormOpen,
  friendName,
  friendModel,
  friendPreset,
  friendDescription,
  friendRole,
  groupFormOpen,
  groupName,
  groupLead,
  groupMembers,
  onSetFriendName,
  onSetFriendModel,
  onSetFriendPreset,
  onSetFriendDescription,
  onSetFriendRole,
  onOpenNewFriend,
  onCancelFriendForm,
  onEditFriend,
  onSetGroupFormOpen,
  onSetGroupName,
  onSetGroupLead,
  onToggleGroupMember,
  onCancelGroupForm,
  onSubmitAction,
}: AgentsViewProps) {
  const [modelProvider, setModelProvider] = useState("all");
  const [modelQuery, setModelQuery] = useState("");
  const [showAllModels, setShowAllModels] = useState(false);

  const muted = { fontSize: scale.sm, color: colors.foregroundMuted };
  const heading = { fontSize: scale.lg, fontWeight: "600" as const, color: colors.foreground };
  const row = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    flexWrap: "wrap" as const,
    gap: 10,
  };
  const inputStyle = {
    backgroundColor: colors.surface1,
    color: colors.foreground,
    fontSize: scale.base,
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
  };

  if (!agentsData) {
    return (
      <Text style={muted}>
        {busy ? "Loading Friends, models and groups…" : "No agent data loaded."}
      </Text>
    );
  }

  const readableFriends = agentsData.friends.filter((f) => f.readable);
  const friendValidation = validateFriendForm({
    editingFriend,
    name: friendName,
    model: friendModel,
    preset: friendPreset,
    role: friendRole,
    existingFriends: agentsData.friends,
  });
  const groupValidation = validateGroupForm({
    name: groupName,
    lead: groupLead,
    members: groupMembers,
    readableFriends,
    existingGroups: agentsData.groups,
  });

  const providers = modelProviders(agentsData.models);
  const effectiveProvider =
    modelProvider !== "all" && providers.includes(modelProvider) ? modelProvider : "all";
  const modelCatalog = filterModels(agentsData.models, {
    provider: effectiveProvider,
    query: modelQuery,
    selectedModel: friendValidation.trimmedModel,
    showAll: showAllModels,
  });
  const canShowFewer = showAllModels && modelCatalog.totalFiltered > 10;

  return (
    <View style={{ gap: 18 }}>
      <View style={{ gap: 10 }}>
        <View style={row}>
          <Text style={{ ...heading, flex: 1 }}>Friends · {agentsData.friends.length}</Text>
          <PanelButton
            label="New Friend"
            accessibilityLabel="New Friend"
            onPress={onOpenNewFriend}
            colors={colors}
            fontSize={scale.sm}
            compact={compact}
            busy={busy}
          />
        </View>
        {!agentsData.friends.length ? (
          <Text style={muted}>No Friends yet. Create one below.</Text>
        ) : null}
        {agentsData.friends.map((friend) => (
          <View
            key={friend.name}
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor:
                friendFormOpen && editingFriend === friend.name ? colors.accent : colors.border,
              backgroundColor: colors.surface1,
              padding: 12,
              gap: 6,
            }}
          >
            <View style={row}>
              <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
                <Text style={heading}>{friend.name}</Text>
                <Text style={muted}>
                  {friend.preset} · {friend.model}
                </Text>
              </View>
              {friend.readable ? (
                <PanelButton
                  label="Edit"
                  accessibilityLabel={`Edit ${friend.name}`}
                  onPress={() => onEditFriend(friend)}
                  colors={colors}
                  fontSize={scale.sm}
                  compact={compact}
                  busy={busy}
                />
              ) : null}
            </View>
            {friend.readable ? (
              <Text style={muted}>{friend.description || "No description"}</Text>
            ) : (
              <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                Unreadable profile (repair in CLI)
              </Text>
            )}
          </View>
        ))}
      </View>

      {friendFormOpen ? (
        <View
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            padding: compact ? 12 : 14,
            gap: 10,
          }}
        >
          <View style={row}>
            <Text style={{ ...heading, flex: 1 }}>
              {editingFriend ? `Edit Friend · ${editingFriend}` : "Create Friend"}
            </Text>
            <PanelButton
              label="Cancel"
              accessibilityLabel="Cancel friend form"
              onPress={onCancelFriendForm}
              colors={colors}
              fontSize={scale.sm}
              compact={compact}
              busy={busy}
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={muted}>Name (slug: a-z, 0-9, -)</Text>
            <TextInput
              editable={!busy && !editingFriend}
              accessibilityLabel="Friend name"
              autoCapitalize="none"
              autoCorrect={false}
              value={friendName}
              onChangeText={onSetFriendName}
              placeholder="e.g. ada"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                ...inputStyle,
                backgroundColor: colors.surface0,
                opacity: editingFriend ? 0.7 : 1,
              }}
            />
            {friendValidation.trimmedName && !friendValidation.nameValid ? (
              <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                Start with a lowercase letter and use up to 32 lowercase letters, digits, or
                hyphens.
              </Text>
            ) : null}
            {friendValidation.duplicateName ? (
              <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                A Friend with that name already exists. Use Edit instead.
              </Text>
            ) : null}
          </View>

          <View style={{ gap: 6 }}>
            <Text style={muted}>Model</Text>
            {agentsData.models.length > 0 ? (
              <View style={{ gap: 8 }}>
                {providers.length > 1 ? (
                  <View style={row}>
                    <Chip
                      label="All"
                      accessibilityLabel="Filter models by all providers"
                      selected={effectiveProvider === "all"}
                      disabled={busy}
                      onPress={() => {
                        setModelProvider("all");
                        setShowAllModels(false);
                      }}
                      colors={colors}
                      scale={scale}
                    />
                    {providers.map((provider) => (
                      <Chip
                        key={provider}
                        label={provider}
                        accessibilityLabel={`Filter models by ${provider}`}
                        selected={effectiveProvider === provider}
                        disabled={busy}
                        onPress={() => {
                          setModelProvider(provider);
                          setShowAllModels(false);
                        }}
                        colors={colors}
                        scale={scale}
                      />
                    ))}
                  </View>
                ) : null}
                <TextInput
                  editable={!busy}
                  accessibilityLabel="Search models"
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={modelQuery}
                  onChangeText={(value) => {
                    setModelQuery(value);
                    setShowAllModels(false);
                  }}
                  placeholder="Search models…"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{ ...inputStyle, backgroundColor: colors.surface0 }}
                />
                {modelCatalog.visible.length > 0 ? (
                  <View style={row}>
                    {modelCatalog.visible.map((m) => (
                      <Chip
                        key={m.id}
                        label={m.isDefault ? `${m.label} (default)` : m.label}
                        accessibilityLabel={`Select model ${m.label}`}
                        selected={friendValidation.trimmedModel === m.id}
                        disabled={busy}
                        onPress={() => onSetFriendModel(m.id)}
                        colors={colors}
                        scale={scale}
                      />
                    ))}
                    {modelCatalog.hasMore ? (
                      <Chip
                        label={`Show all ${modelCatalog.totalFiltered} models`}
                        accessibilityLabel={`Show all ${modelCatalog.totalFiltered} models`}
                        selected={false}
                        disabled={busy}
                        onPress={() => setShowAllModels(true)}
                        colors={colors}
                        scale={scale}
                      />
                    ) : canShowFewer ? (
                      <Chip
                        label="Show fewer"
                        accessibilityLabel="Show fewer models"
                        selected={false}
                        disabled={busy}
                        onPress={() => setShowAllModels(false)}
                        colors={colors}
                        scale={scale}
                      />
                    ) : null}
                  </View>
                ) : (
                  <Text style={muted}>No models match the current filter.</Text>
                )}
              </View>
            ) : null}
            <TextInput
              editable={!busy}
              accessibilityLabel="Model ID"
              autoCapitalize="none"
              autoCorrect={false}
              value={friendModel}
              onChangeText={onSetFriendModel}
              placeholder="provider/model-id"
              placeholderTextColor={colors.foregroundMuted}
              style={{ ...inputStyle, backgroundColor: colors.surface0 }}
            />
            {friendValidation.trimmedModel && !friendValidation.modelValid ? (
              <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                Use provider/model format (for example anthropic/claude-sonnet-4-5).
              </Text>
            ) : null}
          </View>

          {!editingFriend ? (
            <View style={{ gap: 6 }}>
              <Text style={muted}>Preset</Text>
              <View style={row}>
                {PRESETS.map((preset) => (
                  <Chip
                    key={preset}
                    label={preset}
                    accessibilityLabel={`Select preset ${preset}`}
                    selected={friendPreset === preset}
                    disabled={busy}
                    onPress={() => onSetFriendPreset(preset)}
                    colors={colors}
                    scale={scale}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <View style={{ gap: 4 }}>
            <Text style={muted}>Description</Text>
            <TextInput
              editable={!busy}
              accessibilityLabel="Friend description"
              value={friendDescription}
              onChangeText={onSetFriendDescription}
              maxLength={2000}
              placeholder="Short summary of what this Friend does"
              placeholderTextColor={colors.foregroundMuted}
              style={{ ...inputStyle, backgroundColor: colors.surface0 }}
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={muted}>
              {editingFriend || friendPreset === "custom"
                ? "Role (ROLE.md)"
                : "Role (optional for preset; customizes ROLE.md)"}
            </Text>
            <TextInput
              editable={!busy}
              accessibilityLabel="Friend role"
              multiline
              value={friendRole}
              onChangeText={onSetFriendRole}
              maxLength={32000}
              placeholder={
                editingFriend || friendPreset === "custom"
                  ? "Instructions for this Friend's ROLE.md"
                  : "Leave empty to use preset defaults, or enter custom ROLE.md text"
              }
              placeholderTextColor={colors.foregroundMuted}
              style={{
                ...inputStyle,
                backgroundColor: colors.surface0,
                minHeight: 96,
                textAlignVertical: "top",
              }}
            />
            {friendValidation.roleMissing ? (
              <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                {editingFriend
                  ? "Role (ROLE.md) cannot be empty when editing a Friend."
                  : "Role (ROLE.md) is required for custom Friends."}
              </Text>
            ) : null}
          </View>

          <View style={{ ...row, justifyContent: "flex-end" }}>
            <PanelButton
              label="Save Friend"
              accessibilityLabel="Save Friend"
              primary
              disabled={!friendValidation.canSave}
              busy={busy}
              onPress={() =>
                onSubmitAction(
                  editingFriend
                    ? {
                        kind: "update-friend",
                        name: editingFriend,
                        model: friendValidation.trimmedModel,
                        description: friendDescription,
                        role: friendRole,
                      }
                    : {
                        kind: "create-friend",
                        name: friendValidation.trimmedName,
                        model: friendValidation.trimmedModel,
                        ...(friendPreset !== "custom" ? { preset: friendPreset } : {}),
                        description: friendDescription,
                        role: friendRole,
                      },
                )
              }
              colors={colors}
              fontSize={scale.base}
              compact={compact}
            />
          </View>
        </View>
      ) : null}

      <View style={{ gap: 10 }}>
        <View style={row}>
          <Text style={{ ...heading, flex: 1 }}>Groups · {agentsData.groups.length}</Text>
          <PanelButton
            label="New Group"
            accessibilityLabel="New Group"
            onPress={() => onSetGroupFormOpen(true)}
            colors={colors}
            fontSize={scale.sm}
            compact={compact}
            busy={busy}
          />
        </View>
        {!agentsData.groups.length ? <Text style={muted}>No groups yet.</Text> : null}
        {agentsData.groups.map((group) => (
          <View
            key={group.name}
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              padding: 12,
              gap: 4,
            }}
          >
            <Text style={heading}>@{group.name}</Text>
            {group.readable ? (
              <Text style={muted}>
                lead {group.lead} · members: {group.members.join(", ")}
              </Text>
            ) : (
              <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                Unreadable group (repair in CLI)
              </Text>
            )}
          </View>
        ))}
      </View>

      {groupFormOpen ? (
        <View
          style={{
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            padding: compact ? 12 : 14,
            gap: 10,
          }}
        >
          <View style={row}>
            <Text style={{ ...heading, flex: 1 }}>Create Group</Text>
            <PanelButton
              label="Cancel"
              accessibilityLabel="Cancel group form"
              onPress={onCancelGroupForm}
              colors={colors}
              fontSize={scale.sm}
              compact={compact}
              busy={busy}
            />
          </View>
          {!readableFriends.length ? (
            <Text style={muted}>Create a readable Friend first to create a group.</Text>
          ) : (
            <>
              <View style={{ gap: 4 }}>
                <Text style={muted}>Group name (slug: a-z, 0-9, -)</Text>
                <TextInput
                  editable={!busy}
                  accessibilityLabel="Group name"
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={groupName}
                  onChangeText={onSetGroupName}
                  placeholder="e.g. core"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{ ...inputStyle, backgroundColor: colors.surface0 }}
                />
                {groupValidation.trimmedName && !groupValidation.nameValid ? (
                  <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                    Start with a lowercase letter and use up to 32 lowercase letters, digits, or
                    hyphens.
                  </Text>
                ) : null}
                {groupValidation.duplicateName ? (
                  <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                    A group with that name already exists.
                  </Text>
                ) : null}
              </View>

              <View style={{ gap: 6 }}>
                <Text style={muted}>Lead</Text>
                <View style={row}>
                  {readableFriends.map((f) => (
                    <Chip
                      key={`lead-${f.name}`}
                      label={f.name}
                      accessibilityLabel={`Select group lead ${f.name}`}
                      selected={groupLead === f.name}
                      disabled={busy}
                      onPress={() => onSetGroupLead(f.name)}
                      colors={colors}
                      scale={scale}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={muted}>Members</Text>
                <View style={row}>
                  {readableFriends.map((f) => (
                    <Chip
                      key={`member-${f.name}`}
                      label={f.name}
                      accessibilityLabel={`Toggle group member ${f.name}`}
                      selected={groupMembers.includes(f.name)}
                      disabled={busy}
                      onPress={() => onToggleGroupMember(f.name)}
                      colors={colors}
                      scale={scale}
                    />
                  ))}
                </View>
              </View>

              <View style={{ ...row, justifyContent: "flex-end" }}>
                <PanelButton
                  label="Create group"
                  accessibilityLabel="Create group"
                  primary
                  disabled={!groupValidation.canCreate}
                  busy={busy}
                  onPress={() =>
                    onSubmitAction({
                      kind: "create-group",
                      name: groupValidation.trimmedName,
                      lead: groupLead,
                      members: groupMembers,
                    })
                  }
                  colors={colors}
                  fontSize={scale.base}
                  compact={compact}
                />
              </View>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
