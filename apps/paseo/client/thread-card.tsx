import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import type { PanelThread } from "../shared/contracts";
import { PanelButton, type Palette, type TypeScale } from "./ui";

export function ThreadCard({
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
