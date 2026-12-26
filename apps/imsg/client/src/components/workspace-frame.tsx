import type { JSX, ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";

import { DesktopSplit } from "@/components/desktop-split";
import { SidebarFooter } from "@/components/sidebar/sidebar-footer";
import { SidebarFrame } from "@/components/sidebar/sidebar-frame";
import { SidebarHeader } from "@/components/sidebar/sidebar-header";
import { useTheme } from "@/hooks/use-theme";
import { headerFace } from "@/lib/header-font";
import { WORKSPACES, type WorkspaceId } from "@/lib/workspaces";

/**
 * A workspace whose code is still on its way: on a wide window its sidebar, with the way to the other workspaces and an
 * empty list, and `children` in the pane beside it. On a phone the tab bar is around it already.
 */
export function WorkspaceFrame({ workspace, wide, children }: {
  readonly workspace: WorkspaceId;
  readonly wide: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  "use no memo";
  const theme = useTheme();
  if (!wide) return <View style={[styles.fill, { backgroundColor: theme.background }]}>{children}</View>;
  return (
    <DesktopSplit
      list={(
        <SidebarFrame
          chrome={(
            <SidebarHeader
              testID="workspace-frame"
              search={<View style={[styles.search, { backgroundColor: theme.field }]} />}
              actions={null}
              below={(
                <Text accessibilityRole="header" style={[styles.label, { color: theme.text }]}>
                  {WORKSPACES.find((each) => each.id === workspace)?.label}
                </Text>
              )}
            />
          )}
          footer={<SidebarFooter workspace={workspace} />}
        >
          {null}
        </SidebarFrame>
      )}
      detail={<View style={[styles.fill, { backgroundColor: theme.thread }]}>{children}</View>}
    />
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  // The size of the search field and of the Contacts heading, so nothing moves when they come.
  search: { borderRadius: 8, flex: 1, height: 30 },
  label: { ...headerFace, fontSize: 15, letterSpacing: -0.15, paddingBottom: 12 },
});
