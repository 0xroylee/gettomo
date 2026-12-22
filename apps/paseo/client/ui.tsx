import { Pressable, Text } from "react-native";

export interface Palette {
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

export interface TypeScale {
  sm: number;
  base: number;
  lg: number;
  xl: number;
}

export function PanelButton({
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

export function Chip({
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
