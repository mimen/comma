import { createElement, type ReactElement, type ReactNode } from "react";
import type { StyleProp, TextStyle, ViewStyle } from "react-native";
import { StyleSheet, unstable_createElement as styled } from "react-native-web";

/**
 * The elements react-native-web's View and Text end up as, class for class, without a component around each. A message is
 * eight of them, and drawing those was most of the cost of scrolling. view-and-text.test.tsx holds the two to the same HTML.
 */
const base = StyleSheet.create({
  view$raw: {
    alignContent: "flex-start", alignItems: "stretch", backgroundColor: "transparent", border: "0 solid black", boxSizing: "border-box",
    display: "flex", flexBasis: "auto", flexDirection: "column", flexShrink: 0, listStyle: "none", margin: 0, minHeight: 0, minWidth: 0,
    padding: 0, position: "relative", textDecoration: "none", zIndex: 0,
  },
  text$raw: {
    backgroundColor: "transparent", border: "0 solid black", boxSizing: "border-box", color: "black", display: "inline", font: "14px System",
    listStyle: "none", margin: 0, padding: 0, position: "relative", textAlign: "start", textDecoration: "none", whiteSpace: "pre-wrap",
    wordWrap: "break-word",
  },
  selectable: { userSelect: "text" },
});

export function box(style: StyleProp<ViewStyle>, ...children: ReactNode[]): ReactElement {
  const { type, props } = styled("div", { style: [base.view$raw, style] });
  return createElement(type, props, ...children);
}

export function label(style: StyleProp<TextStyle>, text: string, selectable?: boolean): ReactElement {
  const { type, props } = styled("div", { style: [base.text$raw, style, selectable && base.selectable] });
  return createElement(type, { ...props, dir: "auto" }, text);
}
