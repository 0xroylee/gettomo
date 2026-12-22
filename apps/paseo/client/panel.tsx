import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import {
  panelRpc,
  type Action,
  type FriendPreset,
  type PanelAgents,
  type PanelData,
  type PanelThread,
} from "../shared/contracts";
import { AgentsView } from "./agents-view";
import {
  defaultModelId,
  editAskDraft,
  errorMessageFor,
  failAsk,
  nextThreadAction,
  prepareAsk,
  projectSessionThread,
  settleAsk,
  threadTaskIds,
  type AskPin,
} from "./state";
import { ThreadCard } from "./thread-card";
import { Chip, PanelButton, type Palette, type TypeScale } from "./ui";

type Tab = "workspace" | "agents";

export function FriendsPanel(props: PluginWorkspacePanelProps) {
  return <Workspace key={props.host.id + ":" + props.workspaceId} {...props} />;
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
  const [askPin, setAskPin] = useState<AskPin | null>(null);

  // Friend form state
  const [friendFormOpen, setFriendFormOpen] = useState(false);
  const [editingFriend, setEditingFriend] = useState<string | null>(null);
  const [friendName, setFriendName] = useState("");
  const [friendModel, setFriendModel] = useState("");
  const [friendPreset, setFriendPreset] = useState<FriendPreset>("engineer");
  const [friendDescription, setFriendDescription] = useState("");
  const [friendRole, setFriendRole] = useState("");

  // Group form state
  const [groupFormOpen, setGroupFormOpen] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupLead, setGroupLead] = useState("");
  const [groupMembers, setGroupMembers] = useState<string[]>([]);

  const pending = useRef(false);
  const askPinRef = useRef<AskPin | null>(null);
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

  const resetGroupForm = () => {
    setGroupName("");
    setGroupLead("");
    setGroupMembers([]);
  };

  const updateChoice = (nextChoice: string) => {
    setChoice(nextChoice);
    const nextPin = editAskDraft(askPinRef.current, nextChoice, prompt);
    askPinRef.current = nextPin;
    setAskPin(nextPin);
  };

  const updatePrompt = (nextPrompt: string) => {
    setPrompt(nextPrompt);
    const nextPin = editAskDraft(askPinRef.current, choice, nextPrompt);
    askPinRef.current = nextPin;
    setAskPin(nextPin);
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
        if (action.kind === "agents" && next.agents.friends.length === 0 && !editingFriend) {
          setFriendFormOpen(true);
        }
      }
      if (action.kind === "ask") {
        const settled = settleAsk(askPinRef.current, next.receipt);
        askPinRef.current = settled.pin;
        setAskPin(settled.pin);
        if (settled.clearPrompt) setPrompt("");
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
        setFriendFormOpen(false);
      }
      if (action.kind === "create-group") {
        setNotice(`Created group @${action.name}.`);
        resetGroupForm();
        setGroupFormOpen(false);
      }
    } catch {
      if (action.kind === "ask") {
        const failed = failAsk(askPinRef.current);
        askPinRef.current = failed;
        setAskPin(failed);
      }
      setProblem(errorMessageFor(action));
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
  const openThreadIds = threadTaskIds(threadData);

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
            {askPin?.unconfirmed ? (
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
                  const prepared = prepareAsk(askPinRef.current, choice, prompt, data.requestId);
                  askPinRef.current = prepared.pin;
                  setAskPin(prepared.pin);
                  void load({ kind: "ask", target: choice, prompt, requestId: prepared.requestId });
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
          {data.sessions.map((s) => {
            const threadView = projectSessionThread(s.taskId, threadData, openThreadIds);
            return (
              <View
                key={s.agentId}
                style={{ borderTopColor: colors.border, borderTopWidth: 1, paddingTop: 13, gap: 9 }}
              >
                <View style={row}>
                  <View style={{ flex: 1, minWidth: 160, gap: 3 }}>
                    <View style={row}>
                      <Text style={heading}>
                        {s.friend} · #{s.taskId}
                      </Text>
                      {threadView.badge ? (
                        <Text
                          style={{
                            fontSize: scale.sm,
                            fontWeight: "600",
                            color: colors.accent,
                          }}
                        >
                          {threadView.badge}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={muted}>
                      {s.status} · task {s.taskStatus}
                    </Text>
                  </View>
                  <View style={row}>
                    <PanelButton
                      label={threadView.buttonLabel}
                      accessibilityLabel={`${threadView.buttonLabel} ${s.taskId}`}
                      onPress={() => {
                        const action = nextThreadAction(s.taskId, threadData, openThreadIds);
                        if (action.kind === "close") {
                          setThreadData(null);
                        } else {
                          void load({ kind: "thread", taskId: action.taskId });
                        }
                      }}
                      colors={colors}
                      fontSize={scale.sm}
                      compact={compact}
                      busy={busy}
                      selected={threadView.selected}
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
            );
          })}
        </>
      ) : null}

      {tab === "agents" ? (
        <AgentsView
          agentsData={agentsData}
          colors={colors}
          scale={scale}
          compact={compact}
          busy={busy}
          editingFriend={editingFriend}
          friendFormOpen={friendFormOpen}
          friendName={friendName}
          friendModel={friendModel}
          friendPreset={friendPreset}
          friendDescription={friendDescription}
          friendRole={friendRole}
          groupFormOpen={groupFormOpen}
          groupName={groupName}
          groupLead={groupLead}
          groupMembers={groupMembers}
          onSetFriendName={setFriendName}
          onSetFriendModel={setFriendModel}
          onSetFriendPreset={setFriendPreset}
          onSetFriendDescription={setFriendDescription}
          onSetFriendRole={setFriendRole}
          onOpenNewFriend={() => {
            resetFriendForm();
            setFriendFormOpen(true);
            setNotice("");
          }}
          onCancelFriendForm={() => {
            resetFriendForm();
            setFriendFormOpen(false);
          }}
          onEditFriend={(friend) => {
            setEditingFriend(friend.name);
            setFriendName(friend.name);
            setFriendModel(friend.model);
            setFriendPreset(friend.preset);
            setFriendDescription(friend.description);
            setFriendRole(friend.role);
            setFriendFormOpen(true);
            setNotice("");
          }}
          onSetGroupFormOpen={setGroupFormOpen}
          onSetGroupName={setGroupName}
          onSetGroupLead={setGroupLead}
          onToggleGroupMember={toggleGroupMember}
          onCancelGroupForm={() => {
            resetGroupForm();
            setGroupFormOpen(false);
          }}
          onSubmitAction={(action) => void load(action)}
        />
      ) : null}
    </ScrollView>
  );
}
