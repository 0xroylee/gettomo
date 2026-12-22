import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  isValidFriendSlug,
  isValidModelId,
  panelRpc,
  type Action,
  type FriendPreset,
  type PanelAgents,
  type PanelData,
  type PanelThread,
} from "../shared/contracts";

type Tab = "workspace" | "agents";

interface Palette {
  surface0: string;
  surface1: string;
  surface2: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  accentForeground: string;
  border: string;
  statusDanger: string;
}

interface TypeScale {
  sm: number;
  base: number;
  lg: number;
  xl: number;
}

const PRESETS: readonly FriendPreset[] = ["engineer", "manager", "custom"];

function defaultModelId(agents: PanelAgents | undefined | null): string {
  return agents?.models.find((m) => m.isDefault)?.id ?? agents?.models[0]?.id ?? "";
}

export function FriendsPanel(props: PluginWorkspacePanelProps) {
  return <Workspace key={props.host.id + ":" + props.workspaceId} {...props} />;
}

function PanelButton({
  label,
  accessibilityLabel,
  onPress,
  colors,
  fontSize,
  compact,
  primary = false,
  disabled = false,
  busy = false,
  selected,
}: {
  label: string;
  accessibilityLabel: string;
  onPress: () => void;
  colors: Palette;
  fontSize: number;
  compact: boolean;
  primary?: boolean;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
}) {
  const active = primary || selected;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={selected === undefined ? undefined : { selected }}
      disabled={busy || disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        backgroundColor: active ? colors.accent : colors.surface2,
        paddingHorizontal: compact ? 12 : 14,
        paddingVertical: compact ? 9 : 11,
        borderRadius: 9,
        opacity: disabled || busy ? 0.5 : pressed ? 0.75 : 1,
      })}
    >
      <Text
        style={{
          fontSize,
          fontWeight: "600",
          color: active ? colors.accentForeground : colors.foreground,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function Chip({
  label,
  detail,
  accessibilityLabel,
  selected,
  disabled,
  onPress,
  colors,
  scale,
}: {
  label: string;
  detail?: string;
  accessibilityLabel: string;
  selected: boolean;
  disabled: boolean;
  onPress: () => void;
  colors: Palette;
  scale: TypeScale;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      disabled={disabled}
      onPress={onPress}
      style={{
        maxWidth: "100%",
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: detail ? 11 : 8,
        borderWidth: 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor: colors.surface1,
        gap: 3,
      }}
    >
      <Text
        style={{
          fontSize: detail ? scale.lg : scale.base,
          fontWeight: "600",
          color: selected ? colors.accent : colors.foreground,
        }}
      >
        {label}
      </Text>
      {detail ? (
        <Text numberOfLines={2} style={{ fontSize: scale.sm, color: colors.foregroundMuted }}>
          {detail}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ThreadCard({
  thread,
  colors,
  scale,
  compact,
  busy,
  navigation,
  onClose,
}: {
  thread: PanelThread;
  colors: Palette;
  scale: TypeScale;
  compact: boolean;
  busy: boolean;
  navigation: PluginWorkspacePanelProps["navigation"];
  onClose: () => void;
}) {
  const cardStyle = {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    padding: compact ? 12 : 14,
    gap: 8,
  };
  const openAgentButton = (agentId: string, label: string) =>
    navigation ? (
      <PanelButton
        label="Open"
        accessibilityLabel={label}
        onPress={() => navigation.openAgent({ agentId })}
        colors={colors}
        fontSize={scale.sm}
        compact={compact}
        busy={busy}
      />
    ) : null;

  return (
    <View style={cardStyle}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ fontSize: scale.lg, fontWeight: "600", color: colors.foreground }}>
            {thread.target} · Thread #{thread.rootId}
          </Text>
          <Text style={{ fontSize: scale.sm, color: colors.foregroundMuted }}>
            {thread.turns.length} {thread.turns.length === 1 ? "turn" : "turns"}
          </Text>
        </View>
        <PanelButton
          label="Close thread"
          accessibilityLabel="Close thread"
          onPress={onClose}
          colors={colors}
          fontSize={scale.sm}
          compact={compact}
          busy={busy}
        />
      </View>

      {thread.turns.map((turn) => {
        const promptTarget =
          turn.kind === "group" && thread.target.startsWith("@") ? thread.target : turn.friend;
        return (
          <View
            key={turn.taskId}
            style={{
              borderTopWidth: 1,
              borderTopColor: colors.border,
              paddingTop: 12,
              gap: 10,
            }}
          >
            <View
              style={{
                borderRadius: 8,
                backgroundColor: colors.surface2,
                padding: 11,
                gap: 4,
              }}
            >
              <Text style={{ fontSize: scale.sm, fontWeight: "600", color: colors.accent }}>
                You -&gt; {promptTarget}
              </Text>
              <Text style={{ fontSize: scale.base, color: colors.foreground }}>{turn.prompt}</Text>
            </View>

            <View
              style={{
                borderRadius: 8,
                backgroundColor: colors.surface0,
                borderWidth: 1,
                borderColor: colors.border,
                padding: 11,
                gap: 6,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <Text
                  style={{
                    flex: 1,
                    fontSize: scale.base,
                    fontWeight: "600",
                    color: colors.foreground,
                  }}
                >
                  {turn.friend} · #{turn.taskId} · {turn.status}
                </Text>
                {openAgentButton(turn.agentId, `Open ${turn.friend} agent`)}
              </View>
              <Text
                style={{
                  fontSize: scale.base,
                  color: turn.reply ? colors.foreground : colors.foregroundMuted,
                }}
              >
                {turn.reply || `Waiting for reply… (${turn.status})`}
              </Text>
            </View>

            {turn.workers.length > 0 ? (
              <View style={{ gap: 8, paddingLeft: compact ? 6 : 12 }}>
                <Text
                  style={{
                    fontSize: scale.sm,
                    fontWeight: "600",
                    color: colors.foregroundMuted,
                  }}
                >
                  Team assignments
                </Text>
                {turn.workers.map((worker) => (
                  <View
                    key={`${turn.taskId}-${worker.ordinal}-${worker.member}`}
                    style={{
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface0,
                      padding: 10,
                      gap: 5,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 8,
                      }}
                    >
                      <Text
                        style={{
                          flex: 1,
                          fontSize: scale.base,
                          fontWeight: "600",
                          color: colors.foreground,
                        }}
                      >
                        {worker.member}
                        {worker.taskId !== null ? ` · #${worker.taskId}` : ""} · {worker.status}
                      </Text>
                      {worker.agentId
                        ? openAgentButton(worker.agentId, `Open ${worker.member} worker agent`)
                        : null}
                    </View>
                    {worker.dependsOn.length > 0 ? (
                      <Text style={{ fontSize: scale.sm, color: colors.foregroundMuted }}>
                        Depends on: {worker.dependsOn.join(", ")}
                      </Text>
                    ) : null}
                    <Text style={{ fontSize: scale.sm, color: colors.foregroundMuted }}>
                      {worker.instructions}
                    </Text>
                    {worker.reply ? (
                      <Text style={{ fontSize: scale.base, color: colors.foreground }}>
                        {worker.reply}
                      </Text>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}

            {turn.synthesis ? (
              <View
                style={{
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: colors.accent,
                  backgroundColor: colors.surface0,
                  padding: 11,
                  gap: 6,
                }}
              >
                <Text style={{ fontSize: scale.sm, fontWeight: "600", color: colors.accent }}>
                  Synthesis report
                </Text>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 8,
                  }}
                >
                  <Text
                    style={{
                      flex: 1,
                      fontSize: scale.base,
                      fontWeight: "600",
                      color: colors.foreground,
                    }}
                  >
                    {turn.synthesis.friend} · #{turn.synthesis.taskId} · {turn.synthesis.status}
                  </Text>
                  {openAgentButton(
                    turn.synthesis.agentId,
                    `Open ${turn.synthesis.friend} synthesis agent`,
                  )}
                </View>
                <Text
                  style={{
                    fontSize: scale.base,
                    color: turn.synthesis.reply ? colors.foreground : colors.foregroundMuted,
                  }}
                >
                  {turn.synthesis.reply || `Waiting for synthesis… (${turn.synthesis.status})`}
                </Text>
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

function Workspace({ workspaceId, theme, layout, navigation }: PluginWorkspacePanelProps) {
  const rpc = useRpc(panelRpc);
  const [tab, setTab] = useState<Tab>("workspace");
  const [data, setData] = useState<PanelData | null>(null);
  const [threadData, setThreadData] = useState<PanelThread | null>(null);
  const [agentsData, setAgentsData] = useState<PanelAgents | null>(null);
  const [choice, setChoice] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [unconfirmedAsk, setUnconfirmedAsk] = useState(false);

  // Friend form state
  const [editingFriend, setEditingFriend] = useState<string | null>(null);
  const [friendName, setFriendName] = useState("");
  const [friendModel, setFriendModel] = useState("");
  const [friendPreset, setFriendPreset] = useState<FriendPreset>("engineer");
  const [friendDescription, setFriendDescription] = useState("");
  const [friendRole, setFriendRole] = useState("");

  // Group form state
  const [groupName, setGroupName] = useState("");
  const [groupLead, setGroupLead] = useState("");
  const [groupMembers, setGroupMembers] = useState<string[]>([]);

  const pending = useRef(false);
  const pendingAskRef = useRef<{ key: string; requestId: string } | null>(null);
  const call = useRef(rpc);
  call.current = rpc;

  const colors: Palette = theme.colors;
  const scale: TypeScale = {
    sm: theme.fontSize?.sm ?? 13,
    base: theme.fontSize?.base ?? 14,
    lg: theme.fontSize?.lg ?? 16,
    xl: theme.fontSize?.xl ?? 22,
  };
  const compact = layout.compact;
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

  const resetFriendForm = (agents?: PanelAgents | null) => {
    setEditingFriend(null);
    setFriendName("");
    setFriendModel(defaultModelId(agents ?? agentsData));
    setFriendPreset("engineer");
    setFriendDescription("");
    setFriendRole("");
  };

  const updateChoice = (nextChoice: string) => {
    setChoice(nextChoice);
    const nextKey = `${nextChoice}\0${prompt.trim()}`;
    if (pendingAskRef.current && pendingAskRef.current.key !== nextKey) {
      pendingAskRef.current = null;
      setUnconfirmedAsk(false);
    }
  };

  const updatePrompt = (nextPrompt: string) => {
    setPrompt(nextPrompt);
    const nextKey = `${choice}\0${nextPrompt.trim()}`;
    if (pendingAskRef.current && pendingAskRef.current.key !== nextKey) {
      pendingAskRef.current = null;
      setUnconfirmedAsk(false);
    }
  };

  const load = async (action: Action) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setProblem("");
    setNotice("");
    try {
      const next = await call.current({ workspaceId, action });
      setData(next);
      if (next.thread !== undefined) setThreadData(next.thread);
      if (next.agents !== undefined) {
        setAgentsData(next.agents);
        if (!editingFriend && !friendModel) {
          const fallback = defaultModelId(next.agents);
          if (fallback) setFriendModel(fallback);
        }
      }
      if (action.kind === "ask") {
        const unresolved =
          next.receipt === null ||
          next.receipt.status === "uncertain" ||
          next.receipt.status === "dispatching";
        if (unresolved) {
          setUnconfirmedAsk(true);
        } else {
          pendingAskRef.current = null;
          setUnconfirmedAsk(false);
          setPrompt("");
        }
      }
      if (action.kind === "collect" && threadData) {
        try {
          const refreshed = await call.current({
            workspaceId,
            action: { kind: "thread", taskId: threadData.rootId },
          });
          setData(refreshed);
          if (refreshed.thread !== undefined) setThreadData(refreshed.thread);
        } catch {
          setProblem("Reply collected, but unable to refresh the open thread.");
        }
      }
      if (action.kind === "create-friend" || action.kind === "update-friend") {
        setNotice(`Saved Friend ${action.name}.`);
        resetFriendForm(next.agents);
      }
      if (action.kind === "create-group") {
        setNotice(`Created group @${action.name}.`);
        setGroupName("");
        setGroupLead("");
        setGroupMembers([]);
      }
    } catch {
      if (action.kind === "ask") setUnconfirmedAsk(true);
      setProblem(
        action.kind === "list" || action.kind === "agents" || action.kind === "thread"
          ? "Cannot reach GetTomo. Check the host CLI and reload."
          : "Outcome unconfirmed. Refresh and inspect before sending again.",
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    void load({ kind: "list" });
  }, []);

  const openAgentsTab = () => {
    setTab("agents");
    void load({ kind: "agents" });
  };

  const refreshCurrentTab = () => {
    if (tab === "agents") {
      void load({ kind: "agents" });
    } else if (threadData) {
      void load({ kind: "thread", taskId: threadData.rootId });
    } else {
      void load({ kind: "list" });
    }
  };

  const target = data?.targets.find((t) => t.name === choice);
  const draftKey = `${choice}\0${prompt.trim()}`;
  const readableFriends = agentsData?.friends.filter((f) => f.readable) ?? [];
  const trimmedFriendName = friendName.trim();
  const trimmedFriendModel = friendModel.trim();
  const friendNameValid = isValidFriendSlug(trimmedFriendName);
  const duplicateFriendName =
    !editingFriend && (agentsData?.friends.some((f) => f.name === trimmedFriendName) ?? false);
  const friendModelValid = isValidModelId(trimmedFriendModel);
  const customRoleMissing =
    !editingFriend && friendPreset === "custom" && !friendRole.trim().length;
  const canSaveFriend =
    friendNameValid && !duplicateFriendName && friendModelValid && !customRoleMissing;

  const trimmedGroupName = groupName.trim();
  const groupNameValid = isValidFriendSlug(trimmedGroupName);
  const canCreateGroup =
    groupNameValid && readableFriends.some((f) => f.name === groupLead) && groupMembers.length > 0;

  const toggleGroupMember = (member: string) => {
    setGroupMembers((current) =>
      current.includes(member) ? current.filter((m) => m !== member) : [...current, member],
    );
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        padding: compact ? 14 : 22,
        gap: 16,
        maxWidth: 880,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={row}>
        <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
          <Text style={{ fontSize: scale.xl, fontWeight: "700", color: colors.foreground }}>
            GetTomo
          </Text>
          <Text style={muted}>{busy ? "Checking local work…" : "This workspace"}</Text>
        </View>
        <View style={row}>
          <PanelButton
            label="Workspace"
            accessibilityLabel="Workspace tab"
            selected={tab === "workspace"}
            onPress={() => setTab("workspace")}
            colors={colors}
            fontSize={scale.sm}
            compact={compact}
            busy={busy}
          />
          <PanelButton
            label="Agents"
            accessibilityLabel="Agents tab"
            selected={tab === "agents"}
            onPress={openAgentsTab}
            colors={colors}
            fontSize={scale.sm}
            compact={compact}
            busy={busy}
          />
          <PanelButton
            label="Refresh"
            accessibilityLabel="Refresh"
            onPress={refreshCurrentTab}
            colors={colors}
            fontSize={scale.sm}
            compact={compact}
            busy={busy}
          />
        </View>
      </View>

      {problem ? (
        <Text
          accessibilityRole="alert"
          style={{ fontSize: scale.base, color: colors.statusDanger }}
        >
          {problem}
        </Text>
      ) : null}

      {notice ? <Text style={{ fontSize: scale.base, color: colors.accent }}>{notice}</Text> : null}

      {tab === "workspace" && data ? (
        <>
          <View style={{ gap: 9 }}>
            <Text style={heading}>New task</Text>
            {!data.targets.length ? (
              <View style={{ gap: 8, alignItems: "flex-start" }}>
                <Text style={muted}>No Friends or groups configured yet.</Text>
                <PanelButton
                  label="Create a Friend in Agents"
                  accessibilityLabel="Switch to Agents tab to create a Friend"
                  onPress={openAgentsTab}
                  colors={colors}
                  fontSize={scale.sm}
                  compact={compact}
                  primary
                  busy={busy}
                />
              </View>
            ) : null}
            <View style={row}>
              {data.targets.map((t) => (
                <Chip
                  key={t.name}
                  label={t.name}
                  detail={t.detail}
                  accessibilityLabel={`Select target ${t.name}`}
                  selected={t.name === choice}
                  disabled={busy}
                  onPress={() => updateChoice(t.name)}
                  colors={colors}
                  scale={scale}
                />
              ))}
            </View>
            <TextInput
              editable={!busy}
              accessibilityLabel="Task instructions"
              multiline
              value={prompt}
              onChangeText={updatePrompt}
              maxLength={8000}
              placeholder="What should they work on?"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                ...inputStyle,
                minHeight: 92,
                textAlignVertical: "top",
              }}
            />
            {unconfirmedAsk ? (
              <Text
                accessibilityRole="alert"
                style={{ fontSize: scale.sm, color: colors.statusDanger }}
              >
                Previous task submission outcome was unconfirmed. Refresh to check sessions, or
                press Start task again to retry idempotently.
              </Text>
            ) : null}
            <View style={row}>
              <View style={{ flex: 1, minWidth: 160 }}>
                <Text style={muted}>
                  {data.receipt
                    ? "Task #" + data.receipt.id + " · " + data.receipt.status
                    : "Uses your local project and model."}
                </Text>
              </View>
              <PanelButton
                label="Start task"
                accessibilityLabel="Start task"
                primary
                disabled={!target || !prompt.trim()}
                busy={busy}
                onPress={() => {
                  const requestId =
                    pendingAskRef.current?.key === draftKey
                      ? pendingAskRef.current.requestId
                      : data.requestId;
                  pendingAskRef.current = { key: draftKey, requestId };
                  void load({ kind: "ask", target: choice, prompt, requestId });
                }}
                colors={colors}
                fontSize={scale.base}
                compact={compact}
              />
            </View>
          </View>

          {threadData ? (
            <ThreadCard
              thread={threadData}
              colors={colors}
              scale={scale}
              compact={compact}
              busy={busy}
              navigation={navigation}
              onClose={() => setThreadData(null)}
            />
          ) : null}

          <Text style={heading}>Sessions · {data.sessions.length}</Text>
          {!data.sessions.length ? (
            <Text style={muted}>No linked sessions in this workspace.</Text>
          ) : null}
          {data.sessions.map((s) => (
            <View
              key={s.agentId}
              style={{ borderTopColor: colors.border, borderTopWidth: 1, paddingTop: 13, gap: 9 }}
            >
              <View style={row}>
                <View style={{ flex: 1, minWidth: 160, gap: 3 }}>
                  <Text style={heading}>
                    {s.friend} · #{s.taskId}
                  </Text>
                  <Text style={muted}>
                    {s.status} · task {s.taskStatus}
                  </Text>
                </View>
                <View style={row}>
                  <PanelButton
                    label="View thread"
                    accessibilityLabel={`View thread ${s.taskId}`}
                    onPress={() => void load({ kind: "thread", taskId: s.taskId })}
                    colors={colors}
                    fontSize={scale.sm}
                    compact={compact}
                    busy={busy}
                    selected={threadData?.rootId === s.taskId}
                  />
                  {navigation ? (
                    <PanelButton
                      label="Open"
                      accessibilityLabel={`Open ${s.friend} session`}
                      onPress={() => navigation.openAgent({ agentId: s.agentId })}
                      colors={colors}
                      fontSize={scale.sm}
                      compact={compact}
                      busy={busy}
                    />
                  ) : null}
                </View>
              </View>
              {s.canCollect ? (
                <View style={{ gap: 5, alignItems: "flex-start" }}>
                  <PanelButton
                    label="Collect reply"
                    accessibilityLabel={`Collect reply for task ${s.taskId}`}
                    onPress={() => void load({ kind: "collect", taskId: s.taskId })}
                    colors={colors}
                    fontSize={scale.sm}
                    compact={compact}
                    busy={busy}
                  />
                  <Text style={muted}>Collecting a group reply can start assigned work.</Text>
                </View>
              ) : null}
            </View>
          ))}
        </>
      ) : null}

      {tab === "agents" ? (
        agentsData ? (
          <View style={{ gap: 18 }}>
            <View style={{ gap: 10 }}>
              <View style={row}>
                <Text style={{ ...heading, flex: 1 }}>Friends · {agentsData.friends.length}</Text>
                <PanelButton
                  label="New Friend"
                  accessibilityLabel="New Friend"
                  onPress={() => resetFriendForm()}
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
                    borderColor: editingFriend === friend.name ? colors.accent : colors.border,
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
                        onPress={() => {
                          setEditingFriend(friend.name);
                          setFriendName(friend.name);
                          setFriendModel(friend.model);
                          setFriendPreset(friend.preset);
                          setFriendDescription(friend.description);
                          setFriendRole(friend.role);
                          setNotice("");
                        }}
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
              <Text style={heading}>
                {editingFriend ? `Edit Friend · ${editingFriend}` : "Create Friend"}
              </Text>
              <View style={{ gap: 4 }}>
                <Text style={muted}>Name (slug: a-z, 0-9, -)</Text>
                <TextInput
                  editable={!busy && !editingFriend}
                  accessibilityLabel="Friend name"
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={friendName}
                  onChangeText={setFriendName}
                  placeholder="e.g. ada"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{
                    ...inputStyle,
                    backgroundColor: colors.surface0,
                    opacity: editingFriend ? 0.7 : 1,
                  }}
                />
                {trimmedFriendName && !friendNameValid ? (
                  <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                    Start with a lowercase letter and use up to 32 lowercase letters, digits, or
                    hyphens.
                  </Text>
                ) : null}
                {duplicateFriendName ? (
                  <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                    A Friend with that name already exists. Use Edit instead.
                  </Text>
                ) : null}
              </View>

              <View style={{ gap: 6 }}>
                <Text style={muted}>Model</Text>
                {agentsData.models.length > 0 ? (
                  <View style={row}>
                    {agentsData.models.map((m) => (
                      <Chip
                        key={m.id}
                        label={m.isDefault ? `${m.label} (default)` : m.label}
                        accessibilityLabel={`Select model ${m.label}`}
                        selected={trimmedFriendModel === m.id}
                        disabled={busy}
                        onPress={() => setFriendModel(m.id)}
                        colors={colors}
                        scale={scale}
                      />
                    ))}
                  </View>
                ) : null}
                <TextInput
                  editable={!busy}
                  accessibilityLabel="Model ID"
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={friendModel}
                  onChangeText={setFriendModel}
                  placeholder="provider/model-id"
                  placeholderTextColor={colors.foregroundMuted}
                  style={{ ...inputStyle, backgroundColor: colors.surface0 }}
                />
                {trimmedFriendModel && !friendModelValid ? (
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
                        onPress={() => setFriendPreset(preset)}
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
                  onChangeText={setFriendDescription}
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
                  onChangeText={setFriendRole}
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
              </View>

              <View style={{ ...row, justifyContent: "flex-end" }}>
                <PanelButton
                  label="Save Friend"
                  accessibilityLabel="Save Friend"
                  primary
                  disabled={!canSaveFriend}
                  busy={busy}
                  onPress={() =>
                    void load(
                      editingFriend
                        ? {
                            kind: "update-friend",
                            name: editingFriend,
                            model: trimmedFriendModel,
                            description: friendDescription,
                            role: friendRole,
                          }
                        : {
                            kind: "create-friend",
                            name: trimmedFriendName,
                            model: trimmedFriendModel,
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

            <View style={{ gap: 10 }}>
              <Text style={heading}>Groups · {agentsData.groups.length}</Text>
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
              <Text style={heading}>Create Group</Text>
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
                      onChangeText={setGroupName}
                      placeholder="e.g. core"
                      placeholderTextColor={colors.foregroundMuted}
                      style={{ ...inputStyle, backgroundColor: colors.surface0 }}
                    />
                    {trimmedGroupName && !groupNameValid ? (
                      <Text style={{ fontSize: scale.sm, color: colors.statusDanger }}>
                        Start with a lowercase letter and use up to 32 lowercase letters, digits, or
                        hyphens.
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
                          onPress={() => setGroupLead(f.name)}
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
                          onPress={() => toggleGroupMember(f.name)}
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
                      disabled={!canCreateGroup}
                      busy={busy}
                      onPress={() =>
                        void load({
                          kind: "create-group",
                          name: trimmedGroupName,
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
          </View>
        ) : (
          <Text style={muted}>
            {busy ? "Loading Friends, models and groups…" : "No agent data loaded."}
          </Text>
        )
      ) : null}
    </ScrollView>
  );
}
