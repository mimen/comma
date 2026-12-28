import { Text, View } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useTheme } from "@/hooks/use-theme";

export function MediaUnavailable({ onMac }: { onMac?: boolean }) {
  const theme = useTheme();
  // Messages never fetched the file, so no retry here can produce it; say so instead of "pending".
  const label = onMac === false ? "Not downloaded on the Mac" : "Media pending or unavailable";
  return <View accessibilityLabel={label} style={{ padding: 16, alignItems: "center", justifyContent: "center" }}>
    <Ionicons name={onMac === false ? "cloud-offline-outline" : "cloud-download-outline"} size={20} color={theme.textSecondary} />
    <Text style={{ color: theme.textSecondary }}>{label}</Text>
  </View>;
}
