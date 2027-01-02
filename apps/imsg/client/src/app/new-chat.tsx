import { router, Stack, useLocalSearchParams } from "expo-router";
import { goBackOrHome } from "@/lib/back-navigation";
import { useLayoutMode } from "@/hooks/use-layout-mode";
import { NewChatContent } from "@/components/lazy-surfaces";

export default function NewChatScreen(): React.JSX.Element | null {
  const { address, name, draftId } = useLocalSearchParams<{ address?: string; name?: string; draftId?: string }>();
  const { wide } = useLayoutMode();
  if (wide) return null;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <NewChatContent
        presentation="screen"
        draftId={draftId}
        onClose={() => goBackOrHome(router)}
        initialContact={address ? { address, name: name || address } : undefined}
      />
    </>
  );
}
