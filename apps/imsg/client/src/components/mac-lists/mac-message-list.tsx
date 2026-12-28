import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";

import { drawNow } from "./draw-now";
import {
  anchoredScrollTop,
  computeOffsets,
  createFrameScheduler,
  samePlaces,
  scrollElementTo,
  scrollOffsetForIndex,
  visibleRange,
  type OffsetLayout,
  type ScrollAnchor,
} from "./virtual-window";

const OVERSCAN = 12;
const DEFAULT_ROW_HEIGHT = 56;
const PIN_THRESHOLD_PX = 40;

export interface MacMessageListHandle {
  /** Inverted contract: offset 0 scrolls to the newest message at the bottom. */
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
  /** `index` is newest-first (0 = newest at bottom, data.length - 1 = oldest at top). */
  scrollToIndex(params: { index: number; viewPosition?: number; animated?: boolean }): void;
  getScrollableNode(): HTMLDivElement | null;
}

export interface MacMessageListProps<T> {
  readonly testID?: string;
  readonly resetKey?: string;
  readonly data: readonly T[];
  readonly keyExtractor: (item: T, index: number) => string;
  readonly renderItem: (info: { item: T; index: number }) => ReactNode;
  readonly estimateItemHeight?: (item: T) => number;
  readonly ListHeaderComponent?: ReactNode;
  readonly contentContainerStyle?: {
    readonly paddingVertical?: number;
    readonly paddingHorizontal?: number;
  };
  readonly onEndReached?: () => void;
  readonly onEndReachedThreshold?: number;
  readonly onStartReached?: () => void;
  readonly onStartReachedThreshold?: number;
  readonly onScrollBeginDrag?: () => void;
  readonly onScrollEndDrag?: () => void;
  readonly onViewableItemsChanged?: (info: { viewableItems: Array<{ item: T; index: number }> }) => void;
}

function MacMessageListInner<T>(
  {
    testID,
    resetKey,
    data,
    keyExtractor,
    renderItem,
    estimateItemHeight,
    ListHeaderComponent,
    contentContainerStyle,
    onEndReached,
    onEndReachedThreshold = 1,
    onStartReached,
    onStartReachedThreshold = 0.2,
    onScrollBeginDrag,
    onScrollEndDrag,
    onViewableItemsChanged,
  }: MacMessageListProps<T>,
  ref: Ref<MacMessageListHandle>,
): ReactElement {
  const scrollElRef = useRef<HTMLDivElement | null>(null);
  const heightsRef = useRef(new Map<string, number>());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(800);
  const [, bumpMeasure] = useState(0);
  const pinnedRef = useRef(true);
  /** The wheel turned up, and the list has yet to hear where the scroll is now. */
  const wheeledUpRef = useRef(false);
  const anchorRef = useRef<ScrollAnchor | null>(null);
  /** Where a smooth scroll is headed: a row, or the newest message when `key` is null. Gone once there, or once a hand takes over. */
  const goalRef = useRef<{ key: string | null; viewPosition: number } | null>(null);
  const prevResetRef = useRef(resetKey);
  const endReachedLenRef = useRef(-1);
  const itemObsRef = useRef<ResizeObserver | null>(null);

  if (prevResetRef.current !== resetKey) {
    prevResetRef.current = resetKey;
    pinnedRef.current = true;
    anchorRef.current = null;
    goalRef.current = null;
    wheeledUpRef.current = false;
    endReachedLenRef.current = -1;
    // The heights stay: a row that is on both pages is not drawn anew, so nothing would measure it again.
  }

  const [scrollFrame] = useState(() =>
    createFrameScheduler(() => {
      if (scrollElRef.current) setScrollTop(scrollElRef.current.scrollTop);
    }),
  );

  const padV = contentContainerStyle?.paddingVertical ?? 0;
  const padH = contentContainerStyle?.paddingHorizontal ?? 0;
  const n = data.length;
  // Chronological top-to-bottom display order: displayIndex 0 is oldest (data[n - 1]).
  const displayKeys = useMemo(() => {
    const out = new Array<string>(n);
    for (let d = 0; d < n; d++) {
      const idx = n - 1 - d;
      out[d] = keyExtractor(data[idx]!, idx);
    }
    return out;
  }, [data, n, keyExtractor]);

  const estimateAt = useCallback(
    (d: number) => (estimateItemHeight ? estimateItemHeight(data[n - 1 - d]!) : DEFAULT_ROW_HEIGHT),
    [data, n, estimateItemHeight],
  );
  const layout = computeOffsets(displayKeys, heightsRef.current, estimateAt);
  // Where this draw will leave the scroll, not where it was. An older page or a new height moves every row, and drawing
  // the rows at the old place first threw away all that are on screen, to build them again a moment later.
  const heldTop = anchorRef.current ? anchoredScrollTop(displayKeys, layout, anchorRef.current, padV) : null;
  const effectiveTop = pinnedRef.current ? Math.max(0, layout.totalHeight + padV * 2 - viewportH) : heldTop ?? scrollTop;
  const slice = visibleRange(layout, Math.max(0, effectiveTop - padV), viewportH, OVERSCAN);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const keysRef = useRef(displayKeys);
  keysRef.current = displayKeys;
  const padVRef = useRef(padV);
  padVRef.current = padV;
  const viewportHRef = useRef(viewportH);
  viewportHRef.current = viewportH;

  const [goalTop] = useState(() => (el: HTMLDivElement): number | null => {
    const goal = goalRef.current;
    if (!goal) return null;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (goal.key === null) return maxTop;
    const d = keysRef.current.indexOf(goal.key);
    return d < 0 ? null : Math.min(maxTop, scrollOffsetForIndex(layoutRef.current, d, el.clientHeight, goal.viewPosition, padVRef.current));
  });

  const checkEnd = (): void => {
    const el = scrollElRef.current;
    if (!el || el.clientHeight === 0 || !onEndReached || n === 0) return;
    // Leaving that end asks again on the next visit: the last request may have been turned down or lost.
    if (el.scrollTop > el.clientHeight * onEndReachedThreshold) endReachedLenRef.current = -1;
    else if (endReachedLenRef.current !== n) {
      endReachedLenRef.current = n;
      onEndReached();
    }
  };
  const checkEndRef = useRef(checkEnd);
  checkEndRef.current = checkEnd;
  // A page too short to scroll never sends a scroll event, so the end is also looked for after a draw or a resize.
  const [endFrame] = useState(() => createFrameScheduler(() => checkEndRef.current()));

  // Rows that come into view have a guessed height until they are drawn. Holding one of those would move the ones being
  // read by what the guess was wrong, so the first that has been measured is held.
  const [rowToHold] = useState(() => (keys: readonly string[], rows: OffsetLayout, y: number, height: number): ScrollAnchor => {
    const { firstVisible, lastVisible } = visibleRange(rows, Math.max(0, y - padVRef.current), height, 0);
    let at = firstVisible;
    while (at < lastVisible && !heightsRef.current.has(keys[at]!)) at++;
    if (!heightsRef.current.has(keys[at]!)) at = firstVisible;
    return { key: keys[at]!, offsetInViewport: padVRef.current + rows.offsets[at]! - y };
  });

  /** The rows as they were when the scroll was last put right. */
  const settledRef = useRef<{ keys: readonly string[]; layout: OffsetLayout } | null>(null);
  // A new function for each draw, so React calls it after every one, before the browser paints. It acts only when a row
  // moved.
  const syncAnchorRef = (contentEl: HTMLDivElement | null): void => {
    const el = scrollElRef.current;
    if (!contentEl || !el) return;
    const settled = settledRef.current;
    if (settled && samePlaces(settled.keys, settled.layout, displayKeys, layout)) return;
    settledRef.current = { keys: displayKeys, layout };
    endFrame.schedule();
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    // Whoever turned the wheel up from the newest message has left it, also before the list hears of that.
    const isLeaving = pinnedRef.current && wheeledUpRef.current && settled !== null && settled.keys.length > 0
      && Math.min(maxTop, settled.layout.totalHeight + padV * 2 - el.clientHeight) - el.scrollTop > PIN_THRESHOLD_PX;
    if (isLeaving) {
      pinnedRef.current = false;
      anchorRef.current = rowToHold(settled.keys, settled.layout, el.scrollTop, el.clientHeight);
    }
    // The browser scrolls first and tells of it later. If it has scrolled on since `anchorRef`, the held row goes along, or
    // the scroll would be pulled back. Rows that turn out shorter on the way move nothing that was being read. A scroll
    // stopped by the list's new end is no scroll by hand.
    const anchor = anchorRef.current;
    const held = settled && anchor && anchoredScrollTop(settled.keys, settled.layout, anchor, padV);
    const ahead = held === null || pinnedRef.current ? 0 : el.scrollTop - held;
    const hasScrolled = anchor !== null && held !== null && Math.abs(ahead) > 1 && !(el.scrollTop >= maxTop - 1 && held > maxTop);
    if (hasScrolled) anchorRef.current = { key: anchor.key, offsetInViewport: anchor.offsetInViewport - ahead };
    if (pinnedRef.current) {
      if (Math.abs(el.scrollTop - maxTop) > 1) {
        el.scrollTop = maxTop;
        setScrollTop(maxTop);
      }
      return;
    }
    if (anchorRef.current) {
      const nextTop = anchoredScrollTop(displayKeys, layout, anchorRef.current, padV);
      if (nextTop !== null) {
        const isOff = Math.abs(el.scrollTop - nextTop) >= 0.5;
        if (isOff) el.scrollTop = nextTop;
        if (isOff || hasScrolled || isLeaving) setScrollTop(nextTop);
      }
    }
    // Rows measured on the way move the goal, and the write above ends a smooth scroll, so it sets off again.
    const goal = goalTop(el);
    if (goal !== null) scrollElementTo(el, goal, true);
  };

  useImperativeHandle(ref, () => ({
    scrollToOffset({ offset, animated }) {
      const el = scrollElRef.current;
      if (!el) return;
      const target = Math.max(0, Math.max(0, el.scrollHeight - el.clientHeight) - offset);
      const smooth = animated === true && Math.abs(el.scrollTop - target) > 1;
      goalRef.current = smooth && offset <= 2 ? { key: null, viewPosition: 1 } : null;
      scrollElementTo(el, target, smooth);
      // A smooth scroll draws the rows it passes as it passes them.
      if (smooth) return;
      pinnedRef.current = offset <= 2;
      anchorRef.current = null;
      setScrollTop(target);
    },
    scrollToIndex({ index, viewPosition = 0.5, animated }) {
      const el = scrollElRef.current;
      const count = keysRef.current.length;
      if (!el || count === 0) return;
      const d = Math.max(0, Math.min(count - 1, count - 1 - index));
      const key = keysRef.current[d]!;
      const target = scrollOffsetForIndex(layoutRef.current, d, el.clientHeight || viewportHRef.current, 1 - viewPosition, padVRef.current);
      const smooth = animated === true && Math.abs(el.scrollTop - target) > 1;
      goalRef.current = smooth ? { key, viewPosition: 1 - viewPosition } : null;
      pinnedRef.current = !smooth && index === 0;
      scrollElementTo(el, target, smooth);
      if (smooth) return;
      anchorRef.current = { key, offsetInViewport: padVRef.current + layoutRef.current.offsets[d]! - target };
      setScrollTop(target);
    },
    getScrollableNode: () => scrollElRef.current,
  }), []);

  const assignScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollElRef.current = el;
    if (!el) return;
    const reportSize = () => {
      if (el.clientHeight > 0) setViewportH((prev) => (Math.abs(prev - el.clientHeight) >= 1 ? el.clientHeight : prev));
    };
    reportSize();
    // The pane shrinks as the composer grows, and the typing dots add height under the newest message. Neither redraws a
    // row, so whoever rests at the newest message is kept there here, before the frame is painted.
    const boxObs = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      reportSize();
      endFrame.schedule();
      if (pinnedRef.current) el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    }) : null;
    boxObs?.observe(el);
    if (el.lastElementChild) boxObs?.observe(el.lastElementChild);
    const itemObs = typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          let changed = false;
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.macRowKey;
            const nextH = entry.contentRect.height;
            if (!key || nextH <= 0) continue;
            const prevH = heightsRef.current.get(key);
            if (prevH !== undefined && Math.abs(prevH - nextH) < 0.5) continue;
            // The rows move in the draw below, and `syncAnchorRef` moves the scroll with them. Moving it here as well
            // counted a row above the screen twice, and what was being read jumped by its height.
            heightsRef.current.set(key, nextH);
            changed = true;
          }
          // A frame later, the rows below would first be seen at a distance from this one, or on top of it.
          if (changed) drawNow(() => bumpMeasure((v) => v + 1));
        })
      : null;
    itemObsRef.current = itemObs;
    // React attaches a row's ref before this one, so the rows of the first draw found no observer to join.
    for (const row of el.querySelectorAll("[data-mac-row-key]")) itemObs?.observe(row);
    return () => {
      boxObs?.disconnect();
      itemObs?.disconnect();
      if (itemObsRef.current === itemObs) itemObsRef.current = null;
      scrollFrame.cancel();
      endFrame.cancel();
      if (scrollElRef.current === el) scrollElRef.current = null;
    };
  }, [endFrame, scrollFrame]);

  const measureNodeRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const key = el.dataset.macRowKey;
    const obs = itemObsRef.current;
    obs?.observe(el);
    if (key) {
      const h = el.getBoundingClientRect().height;
      const prev = heightsRef.current.get(key);
      // Drawn at a guessed height so far. A state change made here is drawn before the browser paints, so nobody sees the guess.
      if (h > 0 && (prev === undefined || Math.abs(prev - h) >= 0.5)) {
        heightsRef.current.set(key, h);
        bumpMeasure((v) => v + 1);
      }
    }
    return () => { obs?.unobserve(el); };
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollElRef.current;
    if (!el) return;
    wheeledUpRef.current = false;
    const y = el.scrollTop;
    const h = el.clientHeight || viewportHRef.current;
    const distBottom = Math.max(0, el.scrollHeight - h) - y;
    const curLayout = layoutRef.current;
    const curKeys = keysRef.current;
    const goal = goalTop(el);
    if (goal !== null && Math.abs(goal - y) <= 1) {
      const key = goalRef.current?.key;
      goalRef.current = null;
      if (key) anchorRef.current = { key, offsetInViewport: padVRef.current + curLayout.offsets[curKeys.indexOf(key)]! - y };
    }
    pinnedRef.current = goalRef.current === null && distBottom <= PIN_THRESHOLD_PX;
    if (curKeys.length > 0) {
      const vis = visibleRange(curLayout, Math.max(0, y - padVRef.current), h, 0);
      // While the held row is still where it was put, it stays the one held: this event may be the list's own scroll to it.
      const held = anchorRef.current && anchoredScrollTop(curKeys, curLayout, anchorRef.current, padVRef.current);
      if (held === null || Math.abs(held - y) > 1) anchorRef.current = rowToHold(curKeys, curLayout, y, h);
      if (onViewableItemsChanged) {
        const topIdx = data.length - 1 - vis.firstVisible;
        const topItem = data[topIdx];
        if (topItem !== undefined) onViewableItemsChanged({ viewableItems: [{ item: topItem, index: topIdx }] });
      }
    }
    checkEndRef.current();
    if (onStartReached && n > 0 && distBottom <= h * onStartReachedThreshold) onStartReached();
    scrollFrame.schedule();
  }, [data, goalTop, n, onStartReached, onStartReachedThreshold, onViewableItemsChanged, scrollFrame]);

  const dropGoal = useCallback(() => { goalRef.current = null; }, []);
  // Only the wheel is a scroll by hand. The list also scrolls itself, on every open and arrival.
  const handleWheel = ({ deltaY }: { deltaY: number }): void => {
    if (deltaY < 0) wheeledUpRef.current = true;
    dropGoal();
    onScrollBeginDrag?.();
    onScrollEndDrag?.();
  };

  const visibleNodes: ReactNode[] = [];
  for (let d = slice.start; d < slice.end; d++) {
    const dataIndex = n - 1 - d;
    const key = displayKeys[d]!;
    visibleNodes.push(
      <div
        key={key}
        data-mac-row-key={key}
        ref={measureNodeRef}
        style={{ position: "absolute", top: layout.offsets[d]!, left: 0, right: 0 }}
      >
        {renderItem({ item: data[dataIndex]!, index: dataIndex })}
      </div>,
    );
  }

  return (
    <div
      ref={assignScrollRef}
      data-testid={testID}
      onScroll={handleScroll}
      onWheel={handleWheel}
      onPointerDown={dropGoal}
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        overflowY: "auto",
        overflowX: "hidden",
        scrollbarGutter: "stable",
        position: "relative",
        paddingTop: padV,
        paddingBottom: padV,
        paddingLeft: padH,
        paddingRight: padH,
        boxSizing: "border-box",
      }}
    >
      {/* The room a short conversation leaves goes above it, so its newest message sits by the composer. */}
      <div ref={syncAnchorRef} style={{ position: "relative", flexShrink: 0, marginTop: "auto", height: layout.totalHeight, width: "100%" }}>
        {visibleNodes}
      </div>
      <div style={{ flexShrink: 0 }}>{ListHeaderComponent ?? null}</div>
    </div>
  );
}

export const MacMessageList = forwardRef(MacMessageListInner) as <T>(
  props: MacMessageListProps<T> & { ref?: Ref<MacMessageListHandle> },
) => ReactElement;
