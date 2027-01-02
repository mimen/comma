import Ionicons from "@expo/vector-icons/Ionicons";
import { memo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { PersonAvatar } from "@/components/avatar";
import { TriageGeometry } from "@/constants/triage-theme";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { useTheme } from "@/hooks/use-theme";
import type { PendingNewDraft } from "@/lib/inbox-model";

function PendingDraftRowInner({
  draft,
  onOpen,
}: {
  readonly draft: PendingNewDraft;
  readonly onOpen?: (draft: PendingNewDraft) => void;
}) {
  const theme = useTheme();
  const { wide: compact } = useLayoutMode();
  const [hovered, setHovered] = useState(false);
  const showHandle = draft.formattedAddress !== draft.displayName;
  const fill = hovered ? theme.rowHover : "transparent";

  return (
    <View style={styles.gap}>
      <Pressable
        testID="pending-draft-row"
        role="button"
        aria-label={[draft.displayName, "New thread", showHandle ? draft.formattedAddress : null, draft.text].filter(Boolean).join(", ")}
        onPress={() => onOpen?.(draft)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={({ pressed }) => [
          styles.row,
          compact ? styles.rowWide : styles.rowPhone,
          { backgroundColor: pressed ? theme.rowSelected : fill },
        ]}
      >
        <PersonAvatar
          address={draft.address}
          name={draft.displayName}
          size={compact ? 32 : 44}
          photoUrl={null}
        />
        <View style={styles.content}>
          <View style={styles.topLine}>
            <Text numberOfLines={1} style={[styles.name, { color: theme.text, fontSize: compact ? 13 : 17 }]}>
              {draft.displayName}
            </Text>
            <View style={styles.badges}>
              {draft.source === "agent" ? (
                <Ionicons aria-hidden name="create-outline" size={compact ? 12 : 14} color={theme.turn} />
              ) : null}
              <Text style={[styles.tag, { color: theme.textTertiary, fontSize: compact ? 11 : 12.5 }]}>
                New thread
              </Text>
            </View>
          </View>
          <Text
            numberOfLines={2}
            style={[styles.preview, { color: theme.textSecondary, fontSize: compact ? 12.5 : 15, lineHeight: compact ? 17 : 20 }]}
          >
            {draft.text}
          </Text>
          {showHandle ? (
            <Text
              numberOfLines={1}
              style={[styles.subtitle, { color: theme.textTertiary, fontSize: compact ? 11.5 : 13, lineHeight: compact ? 15 : 18 }]}
            >
              {draft.formattedAddress}
            </Text>
          ) : null}
        </View>
      </Pressable>
    </View>
  );
}

export const PendingDraftRow = memo(PendingDraftRowInner);

const styles = StyleSheet.create({
  gap: { marginBottom: TriageGeometry.rowGap },
  row: { alignItems: "flex-start", flexDirection: "row" },
  rowWide: { borderRadius: TriageGeometry.rowRadius, gap: 10, paddingBottom: 10, paddingHorizontal: 10, paddingTop: 9 },
  rowPhone: { alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 11 },
  content: { flex: 1, minWidth: 0 },
  topLine: { alignItems: "center", flexDirection: "row", gap: 6, justifyContent: "space-between" },
  name: { flex: 1, fontWeight: "600", minWidth: 0 },
  badges: { alignItems: "center", flexDirection: "row", gap: 4, flexShrink: 0 },
  tag: { fontWeight: "500" },
  preview: { marginTop: 2 },
  subtitle: { marginTop: 2 },
});
