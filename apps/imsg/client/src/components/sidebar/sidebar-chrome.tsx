import { Platform, StyleSheet, View } from "react-native";

import { useTheme } from "@/hooks/use-theme";
import { SIDEBAR_TITLE_HEIGHT } from "@/lib/sidebar-metrics";

/**
 * The phone list's fixed top bar: the tabs, which are the page title, with the
 * actions on the right, and an optional row under them. The list scrolls under the frosted bar.
 */
export function SidebarChrome({ tabs, actions, below }: { readonly tabs?: React.ReactNode; readonly actions: React.ReactNode; readonly below?: React.ReactNode }): React.JSX.Element {
  const theme = useTheme();
  const glass =
    Platform.OS === "web"
      ? ({ backgroundColor: `${theme.background}EB`, backdropFilter: "blur(20px)", WebkitBackdropFilter: "blur(20px)" } as object)
      : { backgroundColor: theme.background };
  return (
    <View style={[styles.bar, glass]}>
      <View style={styles.row}>
        <View style={styles.tabs}>{tabs}</View>
        <View style={styles.actions}>{actions}</View>
      </View>
      {below}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    left: 0,
    paddingLeft: 20,
    paddingRight: 12,
    position: "absolute",
    right: 0,
    top: 0,
    zIndex: 10,
  },
  row: { alignItems: "center", flexDirection: "row", height: SIDEBAR_TITLE_HEIGHT },
  tabs: { flex: 1, minWidth: 0 },
  actions: { flexDirection: "row", gap: 4 },
});
