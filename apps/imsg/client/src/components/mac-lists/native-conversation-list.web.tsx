import type { FlatList } from "react-native";

/** On web every list renders MacConversationList or MacMessageList, so RNW FlatList is never bundled. */
export const NativeFlatList = null as unknown as typeof FlatList;
