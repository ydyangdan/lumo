import { localize } from "./mobile-copy";
import React, { type ComponentProps } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "./MobileIcon";
import { useMobileTheme, createThemedStyles } from "./mobile-theme";

export function FilePreviewSurface({ style, ...props }: ComponentProps<typeof View>) {
  const filePreviewStyles = useFilePreviewStyles();
  const { top, bottom, left, right } = useSafeAreaInsets();
  return (
    <View
      {...props}
      style={[
        filePreviewStyles.surface,
        { paddingTop: top, paddingBottom: bottom, paddingLeft: left, paddingRight: right },
        style,
      ]}
    />
  );
}

export function FilePreviewNavigation({
  title,
  listLabel,
  fileLabel,
  icon,
  index,
  count,
  expanded,
  nextDisabled,
  onToggle,
  onStep,
}: {
  title: string;
  listLabel: string;
  fileLabel: string;
  icon: "documents-outline" | "git-compare-outline";
  index: number;
  count: number;
  expanded: boolean;
  nextDisabled?: boolean;
  onToggle: () => void;
  onStep: (direction: -1 | 1) => void;
}) {
  const { colors } = useMobileTheme();
  const filePreviewStyles = useFilePreviewStyles();
  return (
    <View style={filePreviewStyles.navigation}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={listLabel}
        accessibilityState={{ expanded }}
        aria-expanded={expanded}
        onPress={onToggle}
        style={[filePreviewStyles.action, filePreviewStyles.fileTrigger]}
      >
        <Ionicons name={icon} size={18} color={colors.text} />
        <Text numberOfLines={1} style={[filePreviewStyles.text, filePreviewStyles.label]}>
          {title} · {count}
        </Text>
        <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={16} color={colors.muted} />
      </Pressable>
      {([-1, 1] as const).map((direction) => {
        const previous = direction === -1;
        const disabled = previous ? index <= 0 : index < 0 || index >= count - 1 || nextDisabled;
        return (
          <React.Fragment key={direction}>
            {!previous && (
              <Text style={filePreviewStyles.counter}>
                {index < 0 ? "" : `${index + 1} / ${count}`}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                previous
                  ? localize("上一个{1}", "Previous {1}", fileLabel)
                  : localize("下一个{1}", "Next {1}", fileLabel)
              }
              disabled={disabled}
              onPress={() => onStep(direction)}
              style={[filePreviewStyles.action, disabled && filePreviewStyles.disabled]}
            >
              <Ionicons
                name={previous ? "chevron-back" : "chevron-forward"}
                size={20}
                color={colors.text}
              />
            </Pressable>
          </React.Fragment>
        );
      })}
    </View>
  );
}

export const useFilePreviewStyles = createThemedStyles(({ colors }) => ({
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    minHeight: 56,
  },
  action: {
    minWidth: 44,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  text: { color: colors.text, fontSize: 14 },

  surface: { flex: 1, backgroundColor: colors.surface },
  loading: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1,
  },
  navigation: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    minHeight: 48,
  },
  fileTrigger: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-start",
    gap: 6,
  },
  label: { flexShrink: 1 },
  counter: { color: colors.muted, fontSize: 12, fontVariant: ["tabular-nums"] },
  disabled: { opacity: 0.35 },
}));
