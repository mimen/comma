import Ionicons from "@expo/vector-icons/Ionicons";
import type { StateCounts, StateFilter } from "@shared/types";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { LiquidTabs } from "./motion/liquid-tabs";
import { Dropdown } from "./ui/dropdown";
import { useTheme } from "@/hooks/use-theme";
import { isTab, VIEWS, viewOf, type FilterChip, type InboxView } from "@/lib/inbox-model";
import type { SavedView } from "@/lib/palette/saved-views";

const WEB = Platform.OS === "web";
const NO_SELECT = WEB ? ({ userSelect: "none", cursor: "pointer" } as object) : null;

function formatCount(count: number): string {
  return count > 999 ? "999+" : String(count);
}

/** A view's count, or undefined when the view has none or counts are still loading. */
function countOf(view: InboxView, counts: StateCounts | null): number | undefined {
  return view.counted ? counts?.[view.id] : undefined;
}

interface ViewTabsProps {
  readonly state: StateFilter;
  readonly counts: StateCounts | null;
  readonly onSelect: (id: StateFilter) => void;
  readonly phone?: boolean;
}

/** A view's label and count, in a tab or as More's own name while that view is open. */
function TabLabel({ view, counts, on, phone }: { readonly view: InboxView | null; readonly counts: StateCounts | null; readonly on: boolean; readonly phone: boolean }) {
  const theme = useTheme();
  const count = view ? countOf(view, counts) : undefined;
  return (
    <View style={styles.tabLabel}>
      <Text numberOfLines={1} style={[phone ? styles.tabTextPhone : styles.tabText, { color: on ? theme.text : theme.textSecondary }]}>{view?.label ?? "More"}</Text>
      {/* Three tabular digits wide, so a count that arrives or grows never moves what follows it. */}
      {view?.counted ? <Text style={[styles.tabCount, { color: theme.textTertiary }]}>{count ? formatCount(count) : ""}</Text> : null}
    </View>
  );
}

const TABS = VIEWS.filter((view) => isTab(view.id));
const MORE = VIEWS.filter((view) => !isTab(view.id));

/** The two views that are always one tap away, and a More menu for the rest that takes the open one's name. */
export function ViewTabs({ state, counts, onSelect, phone = false }: ViewTabsProps) {
  const theme = useTheme();
  const other = isTab(state) ? null : viewOf(state);
  return (
    <View style={[styles.tabs, phone && styles.tabsPhone]}>
      <LiquidTabs
        tabs={TABS.map((view) => {
          const count = countOf(view, counts);
          return { key: view.id, label: view.label, accessibilityLabel: count === undefined ? view.label : `${view.label}, ${count}` };
        })}
        value={state}
        onChange={onSelect}
        renderLabel={(tab) => <TabLabel view={viewOf(tab.key)} counts={counts} on={tab.key === state} phone={phone} />}
        style={phone ? styles.tabGapPhone : styles.tabGap}
        tabStyle={styles.tab}
      />
      <Dropdown
        label="More views"
        value={state}
        options={MORE.map((view) => {
          const count = countOf(view, counts);
          return { value: view.id, label: view.label, icon: <ViewGlyph view={view} />, trailing: count ? formatCount(count) : undefined };
        })}
        onChange={onSelect}
        variant="title"
        menuWidth={220}
        style={styles.more}
        renderTrigger={() => (
          <>
            <TabLabel view={other} counts={counts} on={other !== null} phone={phone} />
            <Ionicons aria-hidden name="chevron-down" size={phone ? 13 : 11} color={theme.icon} />
            {other ? <View aria-hidden style={[styles.moreBar, { backgroundColor: theme.lensBar }]} /> : null}
          </>
        )}
      />
    </View>
  );
}

function ViewGlyph({ view }: { readonly view: InboxView }) {
  const theme = useTheme();
  return <Ionicons aria-hidden name={view.icon} size={14} color={theme.icon} style={{ width: 14, textAlign: "center" }} />;
}

/** Saved views, then the active filter chips, then Clear all. Phone puts the count line first. */
export function FilterChipRow({
  chips,
  views,
  onRemove,
  onClearAll,
  onOpenView,
  onDeleteView,
  countLine,
  phone = false,
}: {
  chips: FilterChip[];
  views: readonly SavedView[];
  onRemove: (chip: FilterChip) => void;
  onClearAll: () => void;
  onOpenView: (view: SavedView) => void;
  onDeleteView: (view: SavedView) => void;
  countLine?: string;
  phone?: boolean;
}) {
  const theme = useTheme();
  if (chips.length === 0 && views.length === 0) return null;
  const clearAll = chips.length > 0 ? (
    <Pressable accessibilityRole="button" onPress={onClearAll} hitSlop={6} style={NO_SELECT}>
      <Text style={[styles.clearAll, { color: theme.textSecondary }]}>Clear all</Text>
    </Pressable>
  ) : null;
  const chipViews = (
    <>
      {views.map((view) => (
        <View key={view.id} style={[styles.chip, styles.viewChip, { backgroundColor: theme.chipBg, borderColor: theme.chipBorder }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={`Open view ${view.name}`} onPress={() => onOpenView(view)} style={[styles.chipBody, NO_SELECT]}>
            <Ionicons aria-hidden name="bookmark-outline" size={11} color={theme.icon} />
            <Text numberOfLines={1} style={[styles.chipLabel, { color: theme.text }]}>{view.name}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={`Delete view ${view.name}`} onPress={() => onDeleteView(view)} hitSlop={6} style={[styles.chipX, NO_SELECT]}>
            <Ionicons aria-hidden name="close" size={11} color={theme.icon} />
          </Pressable>
        </View>
      ))}
      {chips.map((chip) => (
        <View key={chip.key} style={[styles.chip, phone && styles.chipPhone, { backgroundColor: theme.chipBg, borderColor: theme.chipBorder }]}>
          <Text numberOfLines={1} style={[styles.chipLabel, phone && styles.chipLabelPhone, { color: theme.text }]}>
            {chip.prefix ? <Text style={{ color: theme.textSecondary, fontWeight: "400" }}>{chip.prefix} </Text> : null}
            {chip.label}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove filter ${chip.prefix ? `${chip.prefix} ` : ""}${chip.label}`}
            onPress={() => onRemove(chip)}
            hitSlop={6}
            style={[styles.chipX, NO_SELECT]}
          >
            <Ionicons aria-hidden name="close" size={phone ? 14 : 11} color={theme.icon} />
          </Pressable>
        </View>
      ))}
    </>
  );
  if (phone) {
    return (
      <View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipsPhone}>{chipViews}</ScrollView>
        {countLine ? (
          <View style={styles.countLine}>
            <Text style={[styles.countLineText, { color: theme.textSecondary }]}>{countLine}</Text>
            {clearAll}
          </View>
        ) : null}
      </View>
    );
  }
  return <View style={styles.chips}>{chipViews}{clearAll}</View>;
}

const styles = StyleSheet.create({
  tabs: { alignItems: "flex-end", flexDirection: "row", gap: 16 },
  tabsPhone: { flexShrink: 1, gap: 14 },
  tabGap: { gap: 16 },
  tabGapPhone: { gap: 14 },
  tab: { alignItems: "center", height: 30, paddingBottom: 0 },
  tabLabel: { alignItems: "baseline", flexDirection: "row", gap: 5 },
  tabText: { fontSize: 13.5, fontWeight: "600" },
  tabTextPhone: { fontSize: 16, fontWeight: "600" },
  tabCount: { fontSize: 12, fontVariant: ["tabular-nums"], fontWeight: "500", minWidth: 14 },
  more: { borderRadius: 7, flexShrink: 1, gap: 4, height: 30, marginLeft: -6, minHeight: 0 },
  moreBar: { borderRadius: 2, bottom: -1, height: 2, left: 6, position: "absolute", right: 6 },
  chips: { alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: 6, paddingBottom: 2, paddingLeft: 14, paddingRight: 12, paddingTop: 10 },
  chipsPhone: { gap: 8, paddingHorizontal: 20, paddingTop: 8 },
  chip: { alignItems: "center", borderRadius: 999, borderWidth: 1, flexDirection: "row", gap: 5, height: 24, paddingLeft: 9, paddingRight: 4 },
  chipPhone: { height: 32, paddingLeft: 12, paddingRight: 8 },
  viewChip: { paddingLeft: 7 },
  chipBody: { alignItems: "center", flexDirection: "row", gap: 4 },
  chipLabel: { fontSize: 12, fontWeight: "500", maxWidth: 180 },
  chipLabelPhone: { fontSize: 15 },
  chipX: { alignItems: "center", borderRadius: 8, height: 16, justifyContent: "center", width: 16 },
  clearAll: { fontSize: 12, fontWeight: "500", marginLeft: 4 },
  countLine: { alignItems: "center", flexDirection: "row", justifyContent: "space-between", paddingHorizontal: 20, paddingTop: 10 },
  countLineText: { fontSize: 13, fontVariant: ["tabular-nums"] },
});
