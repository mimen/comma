import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { createElement, type ComponentType, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as toolkit from "react-native-web";
import { box, label } from "./view-and-text.web";

const { View, Text, StyleSheet } = toolkit as unknown as Record<"View" | "Text", ComponentType<Record<string, unknown>>> & typeof toolkit;

/** The page as a tree of tags, with attributes in one order and class names as a set. */
function tree(element: ReactElement): string {
  const { document } = new JSDOM(renderToStaticMarkup(element)).window;
  for (const node of document.body.querySelectorAll("*")) {
    const attributes = [...node.attributes].map(({ name, value }) => [name, name === "class" ? value.split(" ").sort().join(" ") : value] as const).sort();
    for (const [name] of attributes) node.removeAttribute(name);
    for (const [name, value] of attributes) node.setAttribute(name, value);
  }
  return document.body.innerHTML;
}

const styles = StyleSheet.create({ named: { alignSelf: "center", marginTop: 4 }, words: { fontSize: 11, fontWeight: "600" } });
const STYLES = [undefined, null, false, { marginTop: 3, gap: 4 }, styles.named, [styles.named, { marginTop: 9 }, false, null], [[styles.words], { color: "rgb(1, 2, 3)", lineHeight: 19, overflowWrap: "anywhere" }]];

test("a box and a label are the elements the toolkit's View and Text end up as", () => {
  for (const style of STYLES as never[]) {
    expect(tree(box(style, box(undefined), null, label(style, "in it")))).toBe(
      tree(createElement(View, { style }, createElement(View, {}), null, createElement(Text, { style }, "in it"))));
    for (const selectable of [undefined, true]) {
      expect(tree(label(style, "words & <marks>", selectable))).toBe(tree(createElement(Text, { style, selectable }, "words & <marks>")));
    }
  }
});
