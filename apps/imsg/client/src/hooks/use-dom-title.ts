import { useCallback } from "react";
import { Platform } from "react-native";

/** A web hover tooltip: RNW drops `title`, so it goes on the DOM node. Touch has no hover; callers give it another way in. */
export function useDomTitle(text: string | null) {
  return useCallback((node: unknown) => {
    if (Platform.OS !== "web" || !(node instanceof HTMLElement)) return;
    if (text) node.setAttribute("title", text);
    else node.removeAttribute("title");
  }, [text]);
}
