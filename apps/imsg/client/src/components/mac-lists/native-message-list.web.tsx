import type { FlashList } from "@shopify/flash-list";

/** On web ConversationListPane renders MacConversationList, so FlashList is never bundled. */
export const NativeFlashList = null as unknown as typeof FlashList;
