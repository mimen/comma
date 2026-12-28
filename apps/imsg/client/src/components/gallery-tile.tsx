import { Pressable, StyleSheet, View } from "react-native";
import { Image } from "expo-image";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useCachedThumbnail } from "@/hooks/use-cached-thumbnail";
import { storedAttachmentThumbnailUrl, type GalleryAttachment } from "@/lib/media-api";
import { MediaUnavailable } from "./media-unavailable";

/** One photo or video under "Shared media". */
export function GalleryTile({
  item,
  index,
  tile,
  onPress,
}: {
  readonly item: GalleryAttachment;
  readonly index: number;
  readonly tile: number;
  readonly onPress: () => void;
}) {
  const thumbnail = useCachedThumbnail(item, item.dateCreated);
  /** It has an address, so the device is still being searched for it. */
  const looking = !thumbnail && storedAttachmentThumbnailUrl(item) !== null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.isVideo ? `Open video ${index + 1}` : `Open photo ${index + 1}`}
      style={[styles.tile, { width: tile, height: tile }]}
      onPress={onPress}
    >
      {thumbnail ? <Image source={{ uri: thumbnail }} style={styles.tileImg} contentFit="cover" /> : looking ? null : <MediaUnavailable />}
      {item.isVideo && (
        // Play badge sits on a fixed dark scrim over media thumbnails:
        // theme-invariant by design.
        <View style={styles.playBadge}>
          <Ionicons name="play" size={14} color="#fff" />
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  tile: { borderRadius: 8, overflow: "hidden" },
  tileImg: { height: "100%", width: "100%" },
  playBadge: {
    alignItems: "center",
    backgroundColor: "rgba(0,0,0,0.5)",
    borderRadius: 11,
    bottom: 4,
    height: 22,
    justifyContent: "center",
    position: "absolute",
    right: 4,
    width: 22,
  },
});
