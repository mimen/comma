import { createElement, type ReactElement, type ReactNode } from "react";
import { type StyleProp, Text, type TextStyle, View, type ViewStyle } from "react-native";

/**
 * The boxes and labels of a message that only hold other things: no ref, no events. Called, not mounted, so the Mac can
 * draw them as bare elements (view-and-text.web.tsx). On the iPhone they are an ordinary View and Text.
 */
export const box = (style: StyleProp<ViewStyle>, ...children: ReactNode[]): ReactElement => createElement(View, { style }, ...children);

export const label = (style: StyleProp<TextStyle>, text: string, selectable?: boolean): ReactElement =>
  createElement(Text, { style, selectable }, text);
