import { FlatList } from "react-native";

/** The list of every screen but the two that have a Mac version. On the Mac it is a file of its own (shared-list.web.tsx). */
export const SharedList = FlatList;

export const loadSharedList = (): Promise<unknown> => Promise.resolve();
