import {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import type { NativeScrollEvent, NativeSyntheticEvent, ViewToken } from "react-native";

import {
  computeOffsets,
  createFrameScheduler,
  scrollElementTo,
  scrollOffsetForIndex,
  visibleRange,
} from "./virtual-window";

const OVERSCAN = 8;
const DEFAULT_ROW_HEIGHT = 72;
/** Within this of the top the list follows its newest row instead of holding still. */
const TOP_SLACK = 8;

export interface MacConversationListHandle {
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
  scrollToIndex(params: { index: number; viewPosition?: number; animated?: boolean }): void;
  getScrollableNode(): HTMLDivElement | null;
}

export interface MacConversationListProps<T> {
  readonly testID?: string;
  readonly data: readonly T[];
  readonly keyExtractor: (item: T, index: number) => string;
  readonly renderItem: (info: { item: T; index: number }) => ReactNode;
  readonly estimateItemHeight?: (item: T) => number;
  readonly ListHeaderComponent?: ReactNode;
  readonly ListEmptyComponent?: ReactNode;
  readonly contentContainerStyle?: {
    readonly paddingTop?: number;
    readonly paddingBottom?: number;
    readonly paddingHorizontal?: number;
  };
  readonly onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
  readonly onScroll?: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onViewableItemsChanged?: (info: { viewableItems: ViewToken[] }) => void;
}

function MacConversationListInner<T>(
  {
    testID,
    data,
    keyExtractor,
    renderItem,
    estimateItemHeight,
    ListHeaderComponent,
    ListEmptyComponent,
    contentContainerStyle,
    onLayout,
    onScroll,
    onViewableItemsChanged,
  }: MacConversationListProps<T>,
  ref: Ref<MacConversationListHandle>,
): ReactElement {
  const scrollElRef = useRef<HTMLDivElement | null>(null);
  const heightsRef = useRef(new Map<string, number>());
  const headerHRef = useRef(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(900);
  const [, bumpMeasure] = useState(0);
  const itemObsRef = useRef<ResizeObserver | null>(null);
  const onLayoutRef = useRef(onLayout);
  onLayoutRef.current = onLayout;

  const [measureFrame] = useState(() => createFrameScheduler(() => bumpMeasure((n) => n + 1)));
  const [scrollFrame] = useState(() =>
    createFrameScheduler(() => {
      if (scrollElRef.current) setScrollTop(scrollElRef.current.scrollTop);
    }),
  );

  const keys = useMemo(() => data.map((item, i) => keyExtractor(item, i)), [data, keyExtractor]);
  const estimateAt = useCallback(
    (index: number) => (estimateItemHeight ? estimateItemHeight(data[index]!) : DEFAULT_ROW_HEIGHT),
    [data, estimateItemHeight],
  );
  const layout = computeOffsets(keys, heightsRef.current, estimateAt);
  const padTop = contentContainerStyle?.paddingTop ?? 0;
  const padBottom = contentContainerStyle?.paddingBottom ?? 0;
  const padH = contentContainerStyle?.paddingHorizontal ?? 0;
  const headerOffset = headerHRef.current + padTop;
  const slice = visibleRange(layout, Math.max(0, scrollTop - headerOffset), viewportH, OVERSCAN);

  // Rows arriving, moving or measuring above the ones on screen must not push those away once the user has scrolled.
  const anchorsRef = useRef<ReadonlyMap<string, number>>(new Map());
  useLayoutEffect(() => {
    let shift = Infinity;
    for (const [key, was] of anchorsRef.current) {
      const at = keys.indexOf(key);
      // A row that itself moved has shifted further than the ones it left behind.
      if (at >= 0 && Math.abs(layout.offsets[at]! - was) < Math.abs(shift)) shift = layout.offsets[at]! - was;
    }
    const el = scrollElRef.current;
    if (el && Number.isFinite(shift) && Math.abs(shift) >= 0.5 && el.scrollTop > TOP_SLACK) {
      el.scrollTop += shift;
      setScrollTop(el.scrollTop);
    }
    const onScreen = visibleRange(layout, Math.max(0, scrollTop - headerOffset), viewportH, 0);
    anchorsRef.current = new Map(keys.slice(onScreen.firstVisible, onScreen.lastVisible + 1).map((key, i) => [key, layout.offsets[onScreen.firstVisible + i]!]));
  });

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const headerOffsetRef = useRef(headerOffset);
  headerOffsetRef.current = headerOffset;
  const viewportHRef = useRef(viewportH);
  viewportHRef.current = viewportH;

  useImperativeHandle(ref, () => ({
    scrollToOffset({ offset, animated }) {
      const el = scrollElRef.current;
      if (!el) return;
      const target = Math.max(0, offset);
      scrollElementTo(el, target, animated);
      setScrollTop(target);
    },
    scrollToIndex({ index, viewPosition = 0, animated }) {
      const el = scrollElRef.current;
      if (!el) return;
      const target = scrollOffsetForIndex(layoutRef.current, index, viewportHRef.current, viewPosition, headerOffsetRef.current);
      scrollElementTo(el, target, animated);
      setScrollTop(target);
    },
    getScrollableNode: () => scrollElRef.current,
  }), []);

  const recordHeight = useCallback((key: string, nextH: number): boolean => {
    if (nextH <= 0) return false;
    if (key === "__header__") {
      if (Math.abs(headerHRef.current - nextH) < 0.5) return false;
      headerHRef.current = nextH;
      return true;
    }
    const prev = heightsRef.current.get(key);
    if (prev !== undefined && Math.abs(prev - nextH) < 0.5) return false;
    heightsRef.current.set(key, nextH);
    return true;
  }, []);

  const assignScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollElRef.current = el;
    if (!el) return;
    const reportSize = () => {
      const h = el.clientHeight;
      if (h > 0) {
        setViewportH((prev) => (Math.abs(prev - h) >= 1 ? h : prev));
        onLayoutRef.current?.({ nativeEvent: { layout: { width: el.clientWidth, height: h } } });
      }
    };
    reportSize();
    const boxObs = typeof ResizeObserver === "function" ? new ResizeObserver(reportSize) : null;
    boxObs?.observe(el);
    const itemObs = typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          let changed = false;
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.macRowKey;
            if (key && recordHeight(key, entry.contentRect.height)) changed = true;
          }
          if (changed) measureFrame.schedule();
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
      measureFrame.cancel();
      if (scrollElRef.current === el) scrollElRef.current = null;
    };
  }, [measureFrame, recordHeight, scrollFrame]);

  const measureNodeRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const key = el.dataset.macRowKey;
    const obs = itemObsRef.current;
    obs?.observe(el);
    // Drawn at a guessed height so far. A state change made here is drawn before the browser paints, so nobody sees the guess.
    if (key && recordHeight(key, el.getBoundingClientRect().height)) bumpMeasure((n) => n + 1);
    return () => { obs?.unobserve(el); };
  }, [recordHeight]);

  const handleScroll = useCallback(() => {
    const el = scrollElRef.current;
    if (!el) return;
    const y = el.scrollTop;
    const h = el.clientHeight || viewportHRef.current;
    const w = el.clientWidth;
    onScroll?.({
      nativeEvent: {
        contentOffset: { x: 0, y },
        contentSize: { width: w, height: el.scrollHeight },
        layoutMeasurement: { width: w, height: h },
      },
    } as NativeSyntheticEvent<NativeScrollEvent>);

    if (onViewableItemsChanged && data.length > 0) {
      const top = Math.max(0, y - headerOffsetRef.current);
      const bottom = top + h;
      const cur = layoutRef.current;
      const vis = visibleRange(cur, top, h, 0);
      const viewableItems: ViewToken[] = [];
      for (let i = vis.firstVisible; i <= vis.lastVisible; i++) {
        const rowTop = cur.offsets[i]!;
        if (rowTop >= top - 1 && rowTop + cur.heights[i]! <= bottom + 1) {
          viewableItems.push({ item: data[i], key: keys[i]!, index: i, isViewable: true });
        }
      }
      onViewableItemsChanged({ viewableItems });
    }
    scrollFrame.schedule();
  }, [data, keys, onScroll, onViewableItemsChanged, scrollFrame]);

  const visibleNodes: ReactNode[] = [];
  for (let i = slice.start; i < slice.end; i++) {
    const key = keys[i]!;
    visibleNodes.push(
      <div
        key={key}
        data-mac-row-key={key}
        ref={measureNodeRef}
        style={{ position: "absolute", top: layout.offsets[i]!, left: 0, right: 0 }}
      >
        {renderItem({ item: data[i]!, index: i })}
      </div>,
    );
  }

  return (
    <div
      ref={assignScrollRef}
      data-testid={testID}
      onScroll={handleScroll}
      style={{
        flex: 1,
        overflowY: "auto",
        overflowX: "hidden",
        overflowAnchor: "none",
        // The pane draws its own.
        scrollbarWidth: "none",
        position: "relative",
        paddingLeft: padH,
        paddingRight: padH,
        paddingTop: padTop,
        paddingBottom: padBottom,
        boxSizing: "border-box",
      }}
    >
      {ListHeaderComponent ? <div data-mac-row-key="__header__" ref={measureNodeRef}>{ListHeaderComponent}</div> : null}
      {data.length === 0 ? (
        ListEmptyComponent ?? null
      ) : (
        <div style={{ position: "relative", height: layout.totalHeight, width: "100%" }}>{visibleNodes}</div>
      )}
    </div>
  );
}

export const MacConversationList = forwardRef(MacConversationListInner) as <T>(
  props: MacConversationListProps<T> & { ref?: Ref<MacConversationListHandle> },
) => ReactElement;
