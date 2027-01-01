import type { ConversationId } from "@shared/types";
import { Pressable, StyleSheet, Text } from "react-native";

import { focusRing, focusVisible, stepFill, type InteractionState } from "@/components/ui/interaction";
import { Radius } from "@/constants/tokens";
import { useDomTitle } from "@/hooks/use-dom-title";
import { useTheme } from "@/hooks/use-theme";
import { passOn, useCanPass } from "@/lib/catch-up-session";
import { shortcutFor } from "@/lib/keyboard/registry";

/** Catch up's Pass, on every open conversation the sitting still waits on and nowhere else. */
export function PassButton({ conversationId, phone = false }: { readonly conversationId: ConversationId; readonly phone?: boolean }): React.JSX.Element | null {
  const theme = useTheme();
  const canPass = useCanPass(conversationId);
  const label = phone ? "Pass" : `Pass (${shortcutFor("conversation.pass")})`;
  const tooltip = useDomTitle(label);
  if (!canPass) return null;
  return (
    <Pressable
      ref={tooltip}
      testID="thread-pass"
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => passOn(conversationId)}
      hitSlop={phone ? 8 : 4}
      style={(state: InteractionState) => [
        styles.button,
        { backgroundColor: stepFill(theme, state, "transparent") },
        focusVisible(state) && focusRing(theme),
      ]}
    >
      <Text style={[styles.label, { color: theme.text }]}>Pass</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: { alignItems: "center", borderRadius: Radius.sm, height: 26, justifyContent: "center", paddingHorizontal: 8 },
  label: { fontSize: 12.5, fontWeight: "600" },
});
