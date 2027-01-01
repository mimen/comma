import { Pressable, StyleSheet, Text, View } from "react-native";

import { focusRing, focusVisible, stepFill, type InteractionState } from "@/components/ui/interaction";
import { Radius } from "@/constants/tokens";
import { useTheme } from "@/hooks/use-theme";

/** The phone's fixed row under the tabs. The desktop row sits in the sidebar header's own flow. */
export const INBOX_ACTIONS_HEIGHT = 40;

function RowButton({ label, onPress, phone, strong = false, disabled = false }: {
  readonly label: string;
  readonly onPress: () => void;
  readonly phone: boolean;
  readonly strong?: boolean;
  readonly disabled?: boolean;
}): React.JSX.Element {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={(state: InteractionState) => [
        styles.button,
        { backgroundColor: stepFill(theme, state, "transparent") },
        disabled && styles.disabled,
        focusVisible(state) && focusRing(theme),
      ]}
    >
      <Text style={[styles.label, phone && styles.labelPhone, { color: strong ? theme.text : theme.textSecondary }]}>{label}</Text>
    </Pressable>
  );
}

interface InboxActionsProps {
  readonly phone: boolean;
  /** Where the sitting is ("Catch up, 2 of 5"), or null outside Catch up. */
  readonly catchingUp: string | null;
  /** How many rows are ticked, or null while not selecting. */
  readonly selected: number | null;
  /** Whether this view lets several be settled at once. */
  readonly canSelect: boolean;
  readonly onCatchUp: () => void;
  /** Null once the sitting is over, when the list itself offers the way back. */
  readonly onLeaveCatchUp: (() => void) | null;
  readonly onSelect: () => void;
  readonly onCancelSelect: () => void;
  readonly onSettleSelected: () => void;
}

/** The one row under the tabs: Catch up and Select, or what either of them is in the middle of. */
export function InboxActions({ phone, catchingUp, selected, canSelect, onCatchUp, onLeaveCatchUp, onSelect, onCancelSelect, onSettleSelected }: InboxActionsProps): React.JSX.Element {
  const theme = useTheme();
  return (
    <View testID="inbox-actions" style={[styles.row, phone && styles.rowPhone]}>
      {catchingUp !== null ? (
        <>
          <Text accessibilityRole="header" accessibilityLiveRegion="polite" style={[styles.label, styles.title, phone && styles.labelPhone, { color: theme.text }]}>{catchingUp}</Text>
          {onLeaveCatchUp ? <RowButton phone={phone} label="Back to inbox" onPress={onLeaveCatchUp} /> : null}
        </>
      ) : selected !== null ? (
        <>
          <RowButton phone={phone} strong label={`Settle ${selected}`} disabled={selected === 0} onPress={onSettleSelected} />
          <RowButton phone={phone} label="Cancel" onPress={onCancelSelect} />
        </>
      ) : (
        <>
          <RowButton phone={phone} label="Catch up" onPress={onCatchUp} />
          {canSelect ? <RowButton phone={phone} label="Select" onPress={onSelect} /> : null}
        </>
      )}
    </View>
  );
}

/** What the list says once every conversation of the sitting is handled. */
export function CatchUpDonePanel({ empty, onNextFive, onLeave }: {
  /** There was nothing to offer in the first place. */
  readonly empty: boolean;
  readonly onNextFive: () => void;
  readonly onLeave: () => void;
}): React.JSX.Element {
  const theme = useTheme();
  const button = (label: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      hitSlop={6}
      style={(state: InteractionState) => [
        styles.panelButton,
        { backgroundColor: stepFill(theme, state, theme.chipBg), borderColor: theme.chipBorder },
        focusVisible(state) && focusRing(theme),
      ]}
    >
      <Text style={[styles.panelLabel, { color: theme.text }]}>{label}</Text>
    </Pressable>
  );
  return (
    <View testID="catch-up-done" style={styles.panel}>
      <Text accessibilityRole="header" style={[styles.panelTitle, { color: theme.text }]}>{empty ? "Nothing to catch up on" : "Done"}</Text>
      <View style={styles.panelButtons}>
        {empty ? null : button("Next five", onNextFive)}
        {button("Back to inbox", onLeave)}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: "center", flexDirection: "row", height: 34, justifyContent: "space-between", marginHorizontal: -6 },
  rowPhone: { height: INBOX_ACTIONS_HEIGHT },
  button: { alignItems: "center", borderRadius: Radius.sm, height: 26, justifyContent: "center", paddingHorizontal: 6 },
  disabled: { opacity: 0.4 },
  label: { fontSize: 12.5, fontVariant: ["tabular-nums"], fontWeight: "500" },
  labelPhone: { fontSize: 15 },
  title: { fontWeight: "600", paddingHorizontal: 6 },
  panel: { alignItems: "center", gap: 14, paddingHorizontal: 24, paddingTop: 48 },
  panelTitle: { fontSize: 15, fontWeight: "600" },
  panelButtons: { flexDirection: "row", gap: 8 },
  panelButton: { alignItems: "center", borderRadius: Radius.sm, borderWidth: 1, height: 32, justifyContent: "center", paddingHorizontal: 12 },
  panelLabel: { fontSize: 13, fontWeight: "600" },
});
