import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useTheme } from "@/hooks/use-theme";
import { formatFileSize } from "./message-meta";

/** A non-media attachment: a download glyph, its name, and its size when known. With no `onPress` there is no copy to open, and it says so. */
export function FileCard({ filename, bytes, onPress }: { filename: string; bytes: number | null; onPress?: () => void }) {
  const theme = useTheme();
  const action = !onPress ? "Unavailable" : Platform.OS === "web" ? "Click to download" : "Tap to download";
  const detail = bytes !== null && bytes > 0 ? `${formatFileSize(bytes)}. ${action}` : action;
  return (
    <Pressable
      accessibilityRole={onPress ? "link" : "text"}
      accessibilityLabel={`${filename}, ${detail}`}
      disabled={!onPress}
      onPress={onPress}
      style={({ hovered, pressed }) => [
        styles.file,
        { backgroundColor: theme.surface, borderColor: theme.dividerStrong },
        (hovered || pressed) && { backgroundColor: theme.rowHover },
      ]}
    >
      <View style={[styles.fileGlyph, { backgroundColor: theme.field }]}>
        <Ionicons name={onPress ? "arrow-down" : "document-outline"} size={18} color={onPress ? theme.text : theme.textSecondary} />
      </View>
      <View style={styles.fileText}>
        <Text numberOfLines={1} style={[styles.fileName, { color: theme.text }]}>{filename}</Text>
        <Text numberOfLines={1} style={[styles.fileDetail, { color: theme.textSecondary }]}>{detail}</Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  file: {
    alignItems: "center",
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: "row",
    gap: 12,
    height: 64,
    paddingHorizontal: 13,
    width: 268,
  },
  fileGlyph: {
    alignItems: "center",
    borderRadius: 20,
    height: 40,
    justifyContent: "center",
    width: 40,
  },
  fileText: { flex: 1, gap: 2 },
  fileName: { fontSize: 12.5, fontWeight: "600" },
  fileDetail: { fontSize: 12, fontVariant: ["tabular-nums"] },
});
