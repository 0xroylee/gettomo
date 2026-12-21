import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, TextInput, View, Pressable } from "react-native";
import { panelRpc, type Action, type PanelData } from "../shared/contracts";

export function FriendsPanel(props: PluginWorkspacePanelProps) {
  return <Workspace key={props.host.id + ":" + props.workspaceId} {...props} />;
}

function Workspace({ workspaceId, theme, layout, navigation }: PluginWorkspacePanelProps) {
  const rpc = useRpc(panelRpc);
  const [data, setData] = useState<PanelData | null>(null);
  const [choice, setChoice] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const pending = useRef(false);
  const call = useRef(rpc);
  call.current = rpc;
  const colors = theme.colors;
  const muted = { fontSize: 13, color: colors.foregroundMuted };
  const heading = { fontSize: 16, fontWeight: "600" as const, color: colors.foreground };
  const row = { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 };
  const target = data?.targets.find((t) => t.name === choice);
  const load = async (action: Action) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setProblem("");
    try {
      const next = await call.current({ workspaceId, action });
      setData(next);
      if (action.kind === "ask") setPrompt("");
    } catch {
      setProblem(
        action.kind === "list"
          ? "Cannot reach Friends. Check the host CLI and reload."
          : "Outcome unconfirmed. Refresh and inspect the session before sending again.",
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  useEffect(() => {
    void load({ kind: "list" });
  }, []);
  const button = (text: string, run: () => void, primary = false, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={text}
      disabled={busy || disabled}
      onPress={run}
      style={({ pressed }) => ({
        backgroundColor: primary ? colors.accent : colors.surface2,
        paddingHorizontal: 14,
        paddingVertical: 11,
        borderRadius: 9,
        opacity: disabled || busy ? 0.5 : pressed ? 0.75 : 1,
      })}
    >
      <Text
        style={{ fontWeight: "600", color: primary ? colors.accentForeground : colors.foreground }}
      >
        {text}
      </Text>
    </Pressable>
  );
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        padding: layout.compact ? 14 : 22,
        gap: 16,
        maxWidth: 880,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={row}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ ...heading, fontSize: 22 }}>Agent Friends</Text>
          <Text style={muted}>{busy ? "Checking local work…" : "This workspace"}</Text>
        </View>
        {button("Refresh", () => void load({ kind: "list" }))}
      </View>
      {problem ? (
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
          {problem}
        </Text>
      ) : null}
      {data ? (
        <>
          <View style={{ gap: 9 }}>
            <Text style={heading}>New task</Text>
            {!data.targets.length ? (
              <Text style={muted}>Create a Friend in the local CLI to start.</Text>
            ) : null}
            <View style={{ ...row, flexWrap: "wrap" }}>
              {data.targets.map((t) => (
                <Pressable
                  key={t.name}
                  accessibilityRole="button"
                  accessibilityState={{ selected: t.name === choice }}
                  disabled={busy}
                  onPress={() => setChoice(t.name)}
                  style={{
                    maxWidth: "100%",
                    borderRadius: 10,
                    padding: 12,
                    borderWidth: 1,
                    borderColor: t.name === choice ? colors.accent : colors.border,
                    backgroundColor: colors.surface1,
                    gap: 4,
                  }}
                >
                  <Text
                    style={{
                      ...heading,
                      color: t.name === choice ? colors.accent : colors.foreground,
                    }}
                  >
                    {t.name}
                  </Text>
                  <Text numberOfLines={2} style={muted}>
                    {t.detail}
                  </Text>
                </Pressable>
              ))}
            </View>
            <TextInput
              editable={!busy}
              accessibilityLabel="Task instructions"
              multiline
              value={prompt}
              onChangeText={setPrompt}
              maxLength={8000}
              placeholder="What should they work on?"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                backgroundColor: colors.surface1,
                color: colors.foreground,
                fontSize: 15,
                padding: 13,
                borderRadius: 10,
                minHeight: 92,
                textAlignVertical: "top",
              }}
            />
            <View style={row}>
              <View style={{ flex: 1 }}>
                <Text style={muted}>
                  {data.receipt
                    ? "Task #" + data.receipt.id + " · " + data.receipt.status
                    : "Uses your local project and model."}
                </Text>
              </View>
              {button(
                "Start task",
                () => void load({ kind: "ask", target: choice, prompt, requestId: data.requestId }),
                true,
                !target || !prompt.trim() || !!problem,
              )}
            </View>
          </View>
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
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={heading}>
                    {s.friend} · #{s.taskId}
                  </Text>
                  <Text style={muted}>
                    {s.status} · task {s.taskStatus}
                  </Text>
                </View>
                {navigation
                  ? button("Open", () => navigation.openAgent({ agentId: s.agentId }))
                  : null}
              </View>
              {s.canCollect ? (
                <View style={{ gap: 5, alignItems: "flex-start" }}>
                  {button("Collect reply", () => void load({ kind: "collect", taskId: s.taskId }))}
                  <Text style={muted}>Collecting a group reply can start assigned work.</Text>
                </View>
              ) : null}
            </View>
          ))}
        </>
      ) : null}
    </ScrollView>
  );
}
