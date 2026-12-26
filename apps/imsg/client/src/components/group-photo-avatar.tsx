import { useState } from "react";
import { Image } from "expo-image";
import Ionicons from "@expo/vector-icons/Ionicons";
import { StyleSheet, View } from "react-native";
import { groupPhotoUrl } from "@/lib/api";
import type { ConversationId } from "@shared/types";
import { useConversation } from "@/hooks/use-chat-directory";
import { useTheme } from "@/hooks/use-theme";

/**
 * Group avatar for call sites that know only the conversation, before its
 * participants load. Falls back to a people glyph behind the cached group photo.
 * Apart from avatar.tsx, which the first visit loads.
 */
export function GroupPhotoAvatar({
  conversationId,
  size,
  iconSize,
}: {
  conversationId: ConversationId;
  size: number;
  iconSize?: number;
}) {
  const theme = useTheme();
  const conversation = useConversation(conversationId);
  const [failedPhoto, setFailedPhoto] = useState<string | null>(null);
  const uri = conversation ? groupPhotoUrl(conversation) : null;
  return (
    <View
      style={[
        styles.circle,
        { width: size, height: size, borderRadius: size / 2, backgroundColor: theme.backgroundElement },
      ]}
    >
      <Ionicons name="people" size={iconSize ?? size * 0.47} color={theme.textSecondary} />
      {uri && uri !== failedPhoto ? (
        <Image
          source={{ uri }}
          onError={() => setFailedPhoto(uri)}
          style={[StyleSheet.absoluteFill, { borderRadius: size / 2 }]}
          contentFit="cover"
          transition={80}
          recyclingKey={conversationId}
          cachePolicy="memory-disk"
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  circle: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
});
