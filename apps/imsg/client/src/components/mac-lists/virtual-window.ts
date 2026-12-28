/**
 * Pure geometry, scroll-anchoring, and ResizeObserver measurement helpers for Mac virtualized lists.
 * Contains zero domain logic: operates strictly on opaque row keys and pixel heights.
 */

export interface OffsetLayout {
  readonly offsets: readonly number[];
  readonly heights: readonly number[];
  readonly totalHeight: number;
}

export interface VisibleSlice {
  readonly start: number;
  readonly end: number;
  readonly firstVisible: number;
  readonly lastVisible: number;
}

export interface ScrollAnchor {
  readonly key: string;
  /** `rowTop - scrollTop` at the moment the anchor was captured. */
  readonly offsetInViewport: number;
}

export function computeOffsets(
  keys: readonly string[],
  measured: ReadonlyMap<string, number>,
  estimateAt: (index: number) => number,
): OffsetLayout {
  const n = keys.length;
  const offsets = new Array<number>(n);
  const heights = new Array<number>(n);
  let y = 0;
  for (let i = 0; i < n; i++) {
    offsets[i] = y;
    const h = measured.get(keys[i]!) ?? estimateAt(i);
    heights[i] = h;
    y += h;
  }
  return { offsets, heights, totalHeight: y };
}

/** Whether every row is where it was. Equal totals are not enough: one row can grow as another shrinks. */
export function samePlaces(keysA: readonly string[], a: OffsetLayout, keysB: readonly string[], b: OffsetLayout): boolean {
  return a.totalHeight === b.totalHeight && keysA.length === keysB.length
    && keysB.every((key, i) => key === keysA[i] && b.offsets[i] === a.offsets[i]);
}

export function findIndexAtOffset(layout: OffsetLayout, targetY: number): number {
  const { offsets, heights } = layout;
  const n = offsets.length;
  if (n === 0 || targetY <= 0) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid]! + heights[mid]! <= targetY) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function visibleRange(
  layout: OffsetLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
): VisibleSlice {
  const n = layout.offsets.length;
  if (n === 0) return { start: 0, end: 0, firstVisible: 0, lastVisible: -1 };
  const top = Math.max(0, scrollTop);
  const bottom = top + Math.max(1, viewportHeight);
  const firstVisible = findIndexAtOffset(layout, top);
  let lastVisible = firstVisible;
  while (lastVisible + 1 < n && layout.offsets[lastVisible + 1]! < bottom) lastVisible += 1;
  return {
    start: Math.max(0, firstVisible - overscan),
    end: Math.min(n, lastVisible + 1 + overscan),
    firstVisible,
    lastVisible,
  };
}

/** Keeps `anchor.key` parked at the exact same viewport offset after prepend or above-viewport resize. */
export function anchoredScrollTop(
  keys: readonly string[],
  layout: OffsetLayout,
  anchor: ScrollAnchor,
  headerHeight = 0,
): number | null {
  const index = keys.indexOf(anchor.key);
  if (index < 0) return null;
  return Math.max(0, headerHeight + layout.offsets[index]! - anchor.offsetInViewport);
}

/** Target `scrollTop` placing `index` at `viewPosition` (0 = top, 0.5 = center, 1 = bottom). */
export function scrollOffsetForIndex(
  layout: OffsetLayout,
  index: number,
  viewportHeight: number,
  viewPosition = 0,
  headerHeight = 0,
): number {
  const n = layout.offsets.length;
  if (n === 0) return 0;
  const clamped = Math.max(0, Math.min(n - 1, index));
  const free = Math.max(0, viewportHeight - layout.heights[clamped]!);
  return Math.max(0, headerHeight + layout.offsets[clamped]! - free * Math.max(0, Math.min(1, viewPosition)));
}

export function scrollElementTo(el: HTMLDivElement, top: number, animated?: boolean): void {
  if (animated && typeof el.scrollTo === "function") el.scrollTo({ top, behavior: "smooth" });
  else el.scrollTop = top;
}

/** Coalesces rapid DOM height/scroll updates into at most one callback per animation frame. */
export function createFrameScheduler(run: () => void): { schedule: () => void; cancel: () => void } {
  let id: number | null = null;
  return {
    schedule() {
      if (id !== null) return;
      if (typeof requestAnimationFrame === "function") {
        id = requestAnimationFrame(() => { id = null; run(); });
      } else {
        run();
      }
    },
    cancel() {
      if (id !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
      id = null;
    },
  };
}
