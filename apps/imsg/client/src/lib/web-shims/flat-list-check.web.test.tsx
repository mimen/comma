import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, createRef, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import * as toolkit from "react-native-web";
import FlatListCheck from "./flat-list-check.web";

const { FlatList } = toolkit as unknown as { FlatList: ComponentType<Record<string, unknown>> };
const LIBRARY = join(import.meta.dir, "../../../node_modules/react-native-gesture-handler/lib/module/findNodeHandle.web.js");
/** The library's file without its comments. */
const code = readFileSync(LIBRARY, "utf8").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

test("the gesture library uses FlatList for one question and nothing else", () => {
  // When this fails after an upgrade, the library does more with the list. Look at what, before changing the stand-in.
  const uses = code.split("\n").filter((line) => /\bFlatList\b/.test(line)).map((line) => line.trim());
  expect(uses).toEqual(["import { FlatList } from 'react-native';", "if (viewRef instanceof FlatList) {"]);
  expect(code.replace(/\s+/g, " ")).toContain("if (viewRef instanceof FlatList) { return viewRef._listRef._scrollRef.firstChild; }");
});

test("the library finds the same element with the stand-in as with the real list", async () => {
  const dom = new JSDOM("<div id='root'></div><p id='plain'></p><div id='wrap' style='display: contents'><b id='inner'></b></div>");
  const names = ["window", "document", "Element", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const before = new Map(names.map((name) => [name, Reflect.get(globalThis, name) as unknown]));
  const { document, Element, HTMLElement, Node } = dom.window;
  Object.assign(globalThis, { window: dom.window, document, Element, HTMLElement, Node, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById("root")!);
  try {
    const list = createRef<{ _listRef: { _scrollRef: HTMLElement } }>();
    await act(async () => { root.render(createElement(FlatList, { ref: list, data: ["a", "b"], keyExtractor: (item: string) => item, renderItem: () => createElement("i") })); });
    const body = code.replace(/^import .*$/gm, "").replace("export default function", "return function");
    const find = (Kind: unknown) => new Function("FlatList", "isRNSVGElement", body)(Kind, () => false) as (ref: unknown) => unknown;
    const real = find(FlatList), standIn = find(FlatListCheck);
    const wrap = document.getElementById("wrap")!;
    expect(standIn(list.current)).toBe(list.current!._listRef._scrollRef.firstChild);
    for (const ref of [list.current, document.getElementById("plain"), wrap, { current: wrap }, { current: null }, { viewTag: wrap }]) {
      expect(standIn(ref)).toBe(real(ref));
    }
    expect(standIn({ current: wrap })).toBe(document.getElementById("inner"));
  } finally {
    await act(async () => { root.unmount(); });
    Object.assign(globalThis, Object.fromEntries(before));
    dom.window.close();
  }
});
