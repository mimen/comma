import { describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement, createRef, memo, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MacConversationList, type MacConversationListHandle } from "./mac-conversation-list";
import { MacMessageList, type MacMessageListHandle } from "./mac-message-list";
import { anchoredScrollTop, computeOffsets, scrollOffsetForIndex, visibleRange } from "./virtual-window";

function withDom<T>(run: (dom: JSDOM) => T): T {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  (globalThis as unknown as { window: unknown }).window = dom.window;
  (globalThis as unknown as { document: unknown }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Run rAF synchronously in unit tests so scroll frames flush deterministically.
  (globalThis as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = () => undefined;
  try {
    return run(dom);
  } finally {
    (globalThis as unknown as { window: unknown }).window = prevWindow;
    (globalThis as unknown as { document: unknown }).document = prevDocument;
    (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = prevRaf;
    (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = prevCancelRaf;
    dom.window.close();
  }
}

describe("virtual-window geometry and scroll anchoring", () => {
  test("computes prefix offsets with variable measured heights and binary-searches visible slice with overscan", () => {
    const keys = Array.from({ length: 100 }, (_, i) => `k-${i}`);
    const measured = new Map<string, number>([
      ["k-0", 40],
      ["k-1", 120],
      ["k-2", 60],
    ]);
    const layout = computeOffsets(keys, measured, () => 50);
    expect(layout.offsets[0]).toBe(0);
    expect(layout.offsets[1]).toBe(40);
    expect(layout.offsets[2]).toBe(160);
    expect(layout.offsets[3]).toBe(220);
    expect(layout.totalHeight).toBe(40 + 120 + 60 + 97 * 50);

    const slice = visibleRange(layout, 1000, 500, 8);
    expect(slice.firstVisible).toBeGreaterThan(0);
    expect(slice.lastVisible).toBeGreaterThan(slice.firstVisible);
    expect(slice.start).toBe(Math.max(0, slice.firstVisible - 8));
    expect(slice.end).toBe(Math.min(100, slice.lastVisible + 1 + 8));
    // First visible row covers scrollTop, last visible row reaches viewport bottom (zero blank rows)
    expect(layout.offsets[slice.firstVisible]! + layout.heights[slice.firstVisible]!).toBeGreaterThan(1000);
    expect(layout.offsets[slice.lastVisible]! + layout.heights[slice.lastVisible]!).toBeGreaterThanOrEqual(1500);
  });

  test("anchoredScrollTop keeps the anchor row pinned to the exact pixel after prepending 50 older rows and resizing above", () => {
    const beforeKeys = Array.from({ length: 50 }, (_, i) => `m-${50 + i}`);
    const measured = new Map<string, number>();
    const beforeLayout = computeOffsets(beforeKeys, measured, () => 60);
    // Scrolled to y = 320 -> m-55 starts at 300, offsetInViewport = 300 - 320 = -20
    const anchor = { key: "m-55", offsetInViewport: beforeLayout.offsets[5]! - 320 };

    // Prepend 50 older rows (each 60px -> +3000px above) AND grow one older row to 140px (+80px)
    const afterKeys = [...Array.from({ length: 50 }, (_, i) => `m-${i}`), ...beforeKeys];
    measured.set("m-10", 140);
    const afterLayout = computeOffsets(afterKeys, measured, () => 60);
    const nextTop = anchoredScrollTop(afterKeys, afterLayout, anchor, 0);

    expect(nextTop).toBe(320 + 50 * 60 + 80);
    // Verify anchor row's visual position relative to viewport is unchanged (0 px jump)
    const newIndex = afterKeys.indexOf("m-55");
    expect(afterLayout.offsets[newIndex]! - nextTop!).toBe(anchor.offsetInViewport);
  });

  test("scrollOffsetForIndex positions top, center, and bottom targets accurately", () => {
    const keys = Array.from({ length: 30 }, (_, i) => `r-${i}`);
    const layout = computeOffsets(keys, new Map(), () => 100);
    // Row 10 sits at y = 1000..1100; viewport = 500
    expect(scrollOffsetForIndex(layout, 10, 500, 0)).toBe(1000);
    expect(scrollOffsetForIndex(layout, 10, 500, 0.5)).toBe(800);
    expect(scrollOffsetForIndex(layout, 10, 500, 1)).toBe(600);
  });
});

describe("MacConversationList", () => {
  test("virtualizes 300 rows with overscan, preserves testIDs, and supports scrollToIndex / scrollToOffset", () => {
    withDom((dom) => {
      const items = Array.from({ length: 300 }, (_, i) => ({ key: `c-${i}`, label: `Chat ${i}` }));
      const handleRef = createRef<MacConversationListHandle>();
      const scrollEvents: number[] = [];
      const root = createRoot(dom.window.document.getElementById("root")!);

      act(() => {
        root.render(
          createElement(MacConversationList<{ key: string; label: string }>, {
            ref: handleRef,
            testID: "conversation-list-scroll",
            data: items,
            keyExtractor: (item) => item.key,
            estimateItemHeight: () => 72,
            onScroll: (e) => scrollEvents.push(e.nativeEvent.contentOffset.y),
            renderItem: ({ item }) =>
              createElement("div", { "data-testid": "conversation-row" }, item.label),
          }),
        );
      });

      const scrollEl = dom.window.document.querySelector('[data-testid="conversation-list-scroll"]') as HTMLDivElement;
      expect(scrollEl).not.toBeNull();
      // Only visible window + overscan (8) rendered, far fewer than 300
      const initialRows = dom.window.document.querySelectorAll('[data-testid="conversation-row"]');
      expect(initialRows.length).toBeGreaterThan(10);
      expect(initialRows.length).toBeLessThan(40);

      // scrollToIndex jumps directly to row 150
      act(() => {
        handleRef.current?.scrollToIndex({ index: 150, viewPosition: 0.5 });
      });
      const renderedLabels = [...dom.window.document.querySelectorAll('[data-testid="conversation-row"]')].map((n) => n.textContent);
      expect(renderedLabels).toContain("Chat 150");

      // scrollToOffset resets to top
      act(() => {
        handleRef.current?.scrollToOffset({ offset: 0 });
      });
      expect(scrollEl.scrollTop).toBe(0);
      act(() => { root.unmount(); });
    });
  });
});

describe("MacMessageList", () => {
  test("scrolling across 300 messages draws well under 3,000 components with zero blank rows", () => {
    withDom((dom) => {
      // Newest-first data: m-299 is newest (bottom), m-0 is oldest (top)
      const items = Array.from({ length: 300 }, (_, i) => ({
        guid: `m-${299 - i}`,
        text: `Message ${299 - i}`,
      }));

      let componentDraws = 0;
      const MemoRow = memo(function MemoRow({ text }: { readonly text: string }): ReactNode {
        componentDraws += 1;
        return createElement("div", { "data-testid": "message-bubble" }, text);
      });

      const handleRef = createRef<MacMessageListHandle>();
      const root = createRoot(dom.window.document.getElementById("root")!);
      act(() => {
        root.render(
          createElement(MacMessageList<{ guid: string; text: string }>, {
            ref: handleRef,
            testID: "thread-message-list",
            resetKey: "conv-300",
            data: items,
            keyExtractor: (item) => item.guid,
            estimateItemHeight: () => 56,
            renderItem: ({ item }) => createElement(MemoRow, { text: item.text }),
          }),
        );
      });

      const scrollEl = dom.window.document.querySelector('[data-testid="thread-message-list"]') as HTMLDivElement;
      expect(scrollEl).not.toBeNull();
      Object.defineProperty(scrollEl, "clientHeight", { value: 800, configurable: true });
      Object.defineProperty(scrollEl, "scrollHeight", { value: 300 * 56, configurable: true });

      // Walk through all 300 messages in 20 scroll steps (~800px each) from bottom to top
      const maxTop = 300 * 56 - 800;
      for (let step = 0; step <= 20; step++) {
        const y = Math.round(maxTop * (1 - step / 20));
        act(() => {
          scrollEl.scrollTop = y;
          scrollEl.dispatchEvent(new dom.window.Event("scroll", { bubbles: false }));
        });
        const rendered = dom.window.document.querySelectorAll('[data-testid="message-bubble"]');
        expect(rendered.length).toBeGreaterThan(0);
      }

      // Criterion 6: scrolling through 300 messages draws far under 3,000 components (down from 31,892)
      expect(componentDraws).toBeLessThan(1_000);
      act(() => { root.unmount(); });
    });
  });

  test("preserves scroll anchor (zero jump) when older messages prepend while scrolled up", () => {
    withDom((dom) => {
      const initial = Array.from({ length: 60 }, (_, i) => ({
        guid: `m-${119 - i}`,
        text: `Message ${119 - i}`,
      }));
      const withOlder = Array.from({ length: 120 }, (_, i) => ({
        guid: `m-${119 - i}`,
        text: `Message ${119 - i}`,
      }));

      const handleRef = createRef<MacMessageListHandle>();
      const root = createRoot(dom.window.document.getElementById("root")!);
      const renderList = (data: typeof initial) =>
        createElement(MacMessageList<{ guid: string; text: string }>, {
          ref: handleRef,
          testID: "thread-message-list",
          resetKey: "conv-anchor",
          data,
          keyExtractor: (item) => item.guid,
          estimateItemHeight: () => 60,
          renderItem: ({ item }) => createElement("div", { "data-testid": "message-bubble" }, item.text),
        });

      act(() => { root.render(renderList(initial)); });
      const scrollEl = dom.window.document.querySelector('[data-testid="thread-message-list"]') as HTMLDivElement;
      Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
      Object.defineProperty(scrollEl, "scrollHeight", { value: 60 * 60, configurable: true });

      // User scrolls up into history (y = 600 -> displayIndex 10 == m-70 sits at top of viewport)
      act(() => {
        scrollEl.scrollTop = 600;
        scrollEl.dispatchEvent(new dom.window.Event("scroll"));
      });

      // Now loadOlder prepends 60 older messages (60 * 60 = +3600px above m-70)
      Object.defineProperty(scrollEl, "scrollHeight", { value: 120 * 60, configurable: true });
      act(() => { root.render(renderList(withOlder)); });

      // scrollTop shifted by +3600px so m-70 stays parked at the exact same pixel (0 px jump!)
      expect(scrollEl.scrollTop).toBe(600 + 60 * 60);
      act(() => { root.unmount(); });
    });
  });
});
