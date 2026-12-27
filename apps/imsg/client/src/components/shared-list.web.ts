import { createElement, type ComponentType } from "react";
import { type FlatList, type FlatListProps, View } from "react-native";
import { deferred } from "./deferred";

/**
 * The toolkit's list, in a file of its own. Every conversation waits for the script that on-demand screens share, and draws
 * none of this. This is the only import of it: a second one would put it back into that script. A screen that draws the list
 * loads it along with itself, so the list is there on the screen's first frame.
 */
const List = deferred(
  () => import("./toolkit-list.web").then((m) => m.FlatList as ComponentType<FlatListProps<unknown>>),
  () => createElement(View, { style: { flex: 1 } }),
);

export const SharedList = List as unknown as typeof FlatList;

export const loadSharedList = (): Promise<unknown> => List.preload();
