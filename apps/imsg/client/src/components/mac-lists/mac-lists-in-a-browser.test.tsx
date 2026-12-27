/**
 * What the Mac lists do in a browser, frame by frame. JSDOM lays nothing out, so `mount` gives it the few rules these
 * lists rely on: rows are as tall as their `data-h`, the scroller clamps, a write to `scrollTop` ends a smooth scroll,
 * and each frame runs scroll events, then animation frames, then resize observers, in that order.
 */
import { describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement, createRef, useState, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MacConversationList } from "./mac-conversation-list";
import { MacMessageList, type MacMessageListHandle } from "./mac-message-list";

let draws = 0;
mock.module("./draw-now", () => ({ drawNow: (change: () => void) => { draws++; change(); } }));

interface Item { id: string; h: number }

interface Stage {
  readonly el: HTMLElement;
  render(node: ReactElement): void;
  /** Runs `count` frames. */
  frames(count?: number): void;
  setPane(height: number): void;
  wheel(delta: number): void;
  /** The row's top and bottom, measured from the top of the pane. Null when it is not drawn. */
  row(id: string): { top: number; bottom: number } | null;
  /** How much of the content lies below the pane. */
  below(): number;
}

const px = (value: string) => Number.parseFloat(value) || 0;

function mount(node: ReactElement, pane: number, run: (stage: Stage) => void): void {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
  const doc = dom.window.document;
  let height = pane;
  let top = 0;
  let glide: number | null = null;
  let scrolled = false;
  let nextFrame = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const observers = new Set<Observer>();

  const scroller = () => doc.querySelector<HTMLElement>('[data-testid="list"]')!;
  const heightOf = (el: Element): number => {
    if (el === scroller()) return height;
    const own = (el as HTMLElement).dataset?.h;
    if (own !== undefined) return Number(own);
    const fixed = px((el as HTMLElement).style.height);
    return fixed || [...el.children].reduce((sum, child) => sum + heightOf(child), 0);
  };
  const inner = () => {
    const style = scroller().style;
    return px(style.paddingTop) + px(style.paddingBottom) + [...scroller().children].reduce((sum, child) => sum + heightOf(child), 0);
  };
  const maxTop = () => Math.max(0, inner() - height);
  const move = (next: number) => {
    const clamped = Math.min(maxTop(), Math.max(0, next));
    if (clamped !== top) scrolled = true;
    top = clamped;
  };

  class Observer {
    private readonly seen = new Map<Element, number | null>();
    constructor(private readonly run: ResizeObserverCallback) { observers.add(this); }
    observe(el: Element) { if (!this.seen.has(el)) this.seen.set(el, null); }
    unobserve(el: Element) { this.seen.delete(el); }
    disconnect() { this.seen.clear(); }
    deliver(): boolean {
      const entries: ResizeObserverEntry[] = [];
      for (const [el, before] of this.seen) {
        const now = el.isConnected ? heightOf(el) : 0;
        if (now === before) continue;
        this.seen.set(el, now);
        entries.push({ target: el, contentRect: { height: now } } as unknown as ResizeObserverEntry);
      }
      if (entries.length > 0) this.run(entries, this as unknown as ResizeObserver);
      return entries.length > 0;
    }
  }

  const proto = dom.window.HTMLElement.prototype;
  Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLElement) { return this === scroller() ? height : 0; } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get(this: HTMLElement) { return this === scroller() ? Math.max(height, inner()) : 0; } });
  Object.defineProperty(proto, "scrollTop", { configurable: true, get: () => top, set: (next: number) => { glide = null; move(next); } });
  proto.scrollTo = function scrollTo(options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) glide = options.top;
  } as typeof proto.scrollTo;
  proto.getBoundingClientRect = function rect(this: HTMLElement) { return { height: heightOf(this) } as DOMRect; };

  const names = ["window", "document", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
  const before = new Map(names.map((name) => [name, Reflect.get(globalThis, name) as unknown]));
  Object.assign(globalThis, {
    window: dom.window, document: doc, ResizeObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (cb: FrameRequestCallback) => { frames.set(nextFrame, cb); return nextFrame++; },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
  });

  const root = createRoot(doc.getElementById("root")!);
  const scrollEvents = () => {
    if (!scrolled) return;
    scrolled = false;
    act(() => { scroller().dispatchEvent(new dom.window.Event("scroll")); });
  };
  const frame = () => {
    if (glide !== null) {
      const left = Math.min(maxTop(), Math.max(0, glide)) - top;
      move(top + (Math.abs(left) <= 400 ? left : Math.sign(left) * 400));
      if (Math.abs(left) <= 400) glide = null;
    }
    scrollEvents();
    act(() => { for (const [id, cb] of [...frames]) { frames.delete(id); cb(0); } });
    for (let pass = 0; pass < 4; pass++) {
      let moved = false;
      act(() => { for (const observer of observers) moved = observer.deliver() || moved; });
      if (!moved) break;
    }
    move(top);
  };
  try {
    const render = (next: ReactElement) => { act(() => { root.render(next); }); move(top); };
    render(node);
    run({
      get el() { return scroller(); },
      render,
      frames(count = 1) { for (let i = 0; i < count; i++) frame(); },
      setPane(next) { height = next; move(top); },
      wheel(delta) {
        act(() => { scroller().dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: delta, bubbles: true })); });
        glide = null;
        move(top + delta);
      },
      row(id) {
        const cell = doc.querySelector<HTMLElement>(`[data-row="${id}"]`)?.closest<HTMLElement>("[data-mac-row-key]");
        if (!cell) return null;
        const content = cell.parentElement!;
        // In a flex column, `margin-top: auto` takes the room the content leaves.
        const pushed = scroller().style.display === "flex" && content.style.marginTop === "auto" ? Math.max(0, height - inner()) : 0;
        const y = px(scroller().style.paddingTop) + pushed + px(cell.style.top) - top;
        return { top: y, bottom: y + heightOf(cell) };
      },
      below: () => maxTop() - top,
    });
    act(() => { root.unmount(); });
  } finally {
    Object.assign(globalThis, Object.fromEntries(before));
    dom.window.close();
  }
}

const box = ({ item }: { item: Item }): ReactNode => createElement("div", { "data-row": item.id, "data-h": item.h });
/** Newest first, as the thread hands them over. */
const messages = (count: number, h: (i: number) => number = () => 50): Item[] =>
  Array.from({ length: count }, (_, i) => ({ id: `m${count - 1 - i}`, h: h(count - 1 - i) }));
/** Real messages are rarely the estimate's height. */
const varied = (i: number) => [36, 40, 120, 36, 300, 60, 36, 180][i % 8]!;
const grow = (items: Item[], id: string, h: number) => items.map((item) => (item.id === id ? { ...item, h } : item));

const thread = (data: readonly Item[], props: Partial<Parameters<typeof MacMessageList<Item>>[0]> = {}) =>
  createElement(MacMessageList<Item>, { testID: "list", data, keyExtractor: (item) => item.id, renderItem: box, ...props });
const list = (data: readonly Item[], props: Partial<Parameters<typeof MacConversationList<Item>>[0]> = {}) =>
  createElement(MacConversationList<Item>, { testID: "list", data, keyExtractor: (item) => item.id, renderItem: box, ...props });

describe("a row that changes height after the list opened", () => {
  test("a message drawn with the first page pushes the ones below it, instead of covering them", () => {
    const items = messages(40);
    mount(thread(items), 600, (stage) => {
      stage.frames(4);
      stage.render(thread(grow(items, "m36", 200)));
      stage.frames(4);
      expect(stage.row("m37")!.top).toBe(stage.row("m36")!.bottom);
      expect(stage.below()).toBe(0);
    });
  });

  test("the ones below it move in the frame that shows its new height, not in the one after", () => {
    const items = messages(40);
    mount(thread(items), 600, (stage) => {
      stage.frames(4);
      for (const h of [200, 30]) {
        stage.render(thread(grow(items, "m36", h)));
        stage.frames(1);
        expect(stage.row("m37")!.top).toBe(stage.row("m36")!.bottom);
        expect(stage.below()).toBe(0);
      }
    });
  });

  test("opening draws nothing for that, one message draws once, and many that change together also draw once", () => {
    const items = messages(40, varied);
    draws = 0;
    mount(thread(items), 600, (stage) => {
      stage.frames(6);
      expect(draws, "while it opens").toBe(0);
      stage.render(thread(grow(items, "m36", 200)));
      stage.frames(4);
      expect(draws, "one message").toBe(1);
      const drawn = stage.el.querySelectorAll("[data-row]").length;
      expect(drawn).toBeGreaterThan(10);
      stage.render(thread(items.map((item) => ({ ...item, h: item.h + 18 }))));
      stage.frames(4);
      expect(draws, `${drawn} messages at once`).toBe(2);
    });
  });

  test("the same in a list of conversations", () => {
    const items = messages(40, () => 72);
    mount(list(items), 600, (stage) => {
      stage.frames(4);
      stage.render(list(grow(items, "m37", 120)));
      stage.frames(4);
      expect(stage.row("m36")!.top).toBe(stage.row("m37")!.bottom);
    });
  });
});

describe("rows that arrive after the list opened empty", () => {
  const gaps = (stage: Stage) => {
    const rows = [...stage.el.querySelectorAll<HTMLElement>("[data-row]")].map((el) => stage.row(el.dataset.row!)!);
    return rows.slice(1).map((row, i) => row.top - rows[i]!.bottom);
  };

  test("conversations sit under each other at once, not at a guess that is put right a frame later", () => {
    mount(list([]), 600, (stage) => {
      stage.frames(3);
      stage.render(list(messages(40, () => 88)));
      expect(gaps(stage).every((gap) => gap === 0)).toBe(true);
    });
  });

  test("so do messages, with the newest one at the bottom of the pane", () => {
    mount(thread([]), 600, (stage) => {
      stage.frames(3);
      stage.render(thread(messages(40, varied)));
      expect(gaps(stage).every((gap) => gap === 0)).toBe(true);
      expect(stage.row("m39")!.bottom).toBe(600);
    });
  });
});

describe("reading older messages", () => {
  test("a photo that gets its height above the screen moves nothing on it", () => {
    const items = messages(60);
    mount(thread(items), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-1000);
      stage.frames(4);
      const before = stage.row("m32")!.top;
      stage.render(thread(grow(items, "m24", 250)));
      const seen = Array.from({ length: 6 }, () => { stage.frames(); return stage.row("m32")!.top; });
      expect(seen).toEqual(seen.map(() => before));
    });
  });

  // The browser scrolls first and tells of it later, so the rows can move in between.
  test("the wheel is not taken back when an older page arrives before the list hears of it", () => {
    const all = messages(100);
    mount(thread(all.slice(0, 60)), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-1000);
      stage.frames(4);
      const before = stage.row("m72")!.top;
      stage.wheel(-300);
      stage.render(thread(all));
      const seen = Array.from({ length: 4 }, () => { stage.frames(); return stage.row("m72")!.top; });
      expect(seen).toEqual(seen.map(() => before + 300));
    });
  });

  // Drawn at a guess of 56 until measured. In the second case a page comes in the middle of the step.
  for (const pages of ["the same page", "an older page"] as const) {
    test(`a wheel step moves what is being read by its whole length, though the rows above, on ${pages}, turn out shorter than guessed`, () => {
      const all = messages(400, (i) => (i < 390 ? 20 : 50));
      const first = pages === "the same page" ? all : all.slice(0, 200);
      mount(thread(first), 600, (stage) => {
        stage.frames(4);
        for (const step of [-400, -400, -400]) { stage.wheel(step); stage.frames(4); }
        const reading = [...stage.el.querySelectorAll<HTMLElement>("[data-row]")].map((el) => el.dataset.row!).find((id) => stage.row(id)!.top > 20)!;
        const before = stage.row(reading)!.top;
        stage.wheel(-500);
        if (first !== all) stage.render(thread(all));
        const seen = Array.from({ length: 4 }, () => { stage.frames(); return stage.row(reading)!.top; });
        expect(seen).toEqual(seen.map(() => before + 500));
      });
    });
  }

  test("a list that gets shorter than the scroll holds the message that was being read, not the one the end stops at", () => {
    const items = messages(60, (i) => (i > 50 ? 200 : 50));
    mount(thread(items), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-1000);
      stage.frames(4);
      const top = [...stage.el.querySelectorAll<HTMLElement>("[data-row]")].map((el) => el.dataset.row!).find((id) => stage.row(id)!.bottom > 0)!;
      const before = stage.row(top)!.top;
      const short = items.map((item) => (Number(item.id.slice(1)) > Number(top.slice(1)) ? { ...item, h: 60 } : item));
      stage.render(thread(short));
      stage.frames(3);
      // The end of the list may come first; nothing else moves it.
      expect(stage.row(top)!.top === before || stage.below() === 0).toBe(true);
    });
  });
});

test("one row above the screen grows as another below it shrinks by as much, and what is being read stays put", () => {
  const items = messages(60);
  mount(thread(items), 600, (stage) => {
    stage.frames(3);
    stage.wheel(-1_000);
    stage.frames(3);
    const drawn = [...stage.el.querySelectorAll<HTMLElement>("[data-row]")].map((el) => el.dataset.row!);
    const above = drawn.filter((id) => stage.row(id)!.bottom < 0)[0]!;
    const below = drawn.filter((id) => stage.row(id)!.top > 600).at(-1)!;
    const reading = drawn.find((id) => stage.row(id)!.top > 100)!;
    const before = stage.row(reading)!.top;
    stage.render(thread(grow(grow(items, above, 90), below, 10)));
    stage.frames(3);
    expect(stage.row(reading)!.top).toBe(before);
  });
});

test("scrolling back through the pages builds each message about once, not again with every page", () => {
  const built = new Map<string, number>();
  function Row({ item }: { item: Item }): ReactNode {
    useState(() => { built.set(item.id, (built.get(item.id) ?? 0) + 1); });
    return box({ item });
  }
  const all = messages(300, varied);
  function Paged(): ReactElement {
    const [count, setCount] = useState(50);
    return thread(all.slice(0, count), {
      renderItem: ({ item }) => createElement(Row, { item }),
      onEndReached: () => setCount((now) => Math.min(all.length, now + 50)),
    });
  }
  mount(createElement(Paged), 600, (stage) => {
    stage.frames(3);
    for (let i = 0; i < 200 && !built.has("m0"); i++) {
      stage.wheel(-480);
      stage.frames(1);
    }
    expect(built.size).toBe(300);
    // A few at the edge of the first screen are built again, once their real heights are known.
    expect([...built.values()].reduce((sum, times) => sum + times, 0)).toBeLessThan(330);
  });
});

describe("resting at the newest message", () => {
  test("it stays in view when the composer grows and the pane gets shorter", () => {
    mount(thread(messages(40)), 600, (stage) => {
      stage.frames(4);
      stage.setPane(480);
      stage.frames(2);
      expect(stage.row("m39")!.bottom).toBe(480);
    });
  });

  // The browser scrolls first and tells of it later, so the rows can change in between.
  test("the wheel is not taken back when a message arrives before the list hears of it", () => {
    mount(thread(messages(60)), 600, (stage) => {
      stage.frames(4);
      const before = stage.row("m55")!.top;
      stage.wheel(-300);
      stage.render(thread(messages(61)));
      const seen = Array.from({ length: 4 }, () => { stage.frames(); return stage.row("m55")!.top; });
      expect(seen).toEqual(seen.map(() => before + 300));
    });
  });

  test("a conversation opened right after a turn of the wheel in another one shows its newest message", () => {
    mount(thread(messages(60), { resetKey: "a" }), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-300);
      stage.render(thread(messages(80).map((item) => ({ ...item, id: `other-${item.id}` })), { resetKey: "b" }));
      stage.frames(3);
      expect(stage.below()).toBe(0);
    });
  });

  test("a list that gets shorter, or a small turn of the wheel, keeps it in view", () => {
    const items = messages(60);
    mount(thread(items), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-20);
      stage.render(thread(messages(61)));
      stage.frames(3);
      expect(stage.below()).toBe(0);
      stage.wheel(-1);
      stage.render(thread(messages(61, (i) => (i > 50 ? 30 : 50))));
      stage.frames(3);
      stage.render(thread(messages(62, (i) => (i > 50 ? 30 : 50))));
      stage.frames(3);
      expect(stage.below()).toBe(0);
    });
  });

  test("the typing dots under it come into view", () => {
    const items = messages(40);
    mount(thread(items, { ListHeaderComponent: null }), 600, (stage) => {
      stage.frames(4);
      stage.render(thread(items, { ListHeaderComponent: createElement("div", { "data-h": 34 }) }));
      stage.frames(2);
      expect(stage.below()).toBe(0);
    });
  });
});

test("a conversation of a few messages sits just above the composer, not at the top of the pane", () => {
  mount(thread(messages(3, () => 40), { contentContainerStyle: { paddingVertical: 16 } }), 600, (stage) => {
    stage.frames(4);
    expect(stage.row("m2")!.bottom).toBe(600 - 16);
  });
});

describe("asking for the next page", () => {
  test("a first page too short to scroll asks for more by itself", () => {
    let asked = 0;
    mount(thread(messages(8), { onEndReached: () => { asked++; } }), 600, (stage) => {
      stage.frames(4);
      expect(asked).toBe(1);
    });
  });

  test("a request that was turned down is made again on the next visit to that end", () => {
    let asked = 0;
    const items = messages(80);
    const estimateItemHeight = () => 50;
    mount(thread(items, { estimateItemHeight, onEndReached: () => { asked++; } }), 600, (stage) => {
      stage.frames(4);
      for (const delta of [-3300, 2500, -2500]) { stage.wheel(delta); stage.frames(3); }
      expect(asked).toBe(2);
    });
  });

  test("a hidden pane asks for nothing", () => {
    let asked = 0;
    mount(thread(messages(8), { onEndReached: () => { asked++; } }), 0, (stage) => {
      stage.frames(4);
      expect(asked).toBe(0);
    });
  });
});

describe("scrolling somewhere on purpose", () => {
  test("sending from deep in the history ends at the sent message", () => {
    const ref = createRef<MacMessageListHandle>();
    const items = messages(100, varied);
    mount(thread(items, { ref } as object), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-5000);
      stage.frames(4);
      stage.render(thread([{ id: "sent", h: 44 }, ...items], { ref } as object));
      act(() => { ref.current!.scrollToOffset({ offset: 0, animated: true }); });
      stage.frames(60);
      expect(stage.below()).toBe(0);
      expect(stage.row("sent")!.bottom).toBe(600);
    });
  });

  test("sending from an old search hit shows the sent message at once, also when both pages hold the same messages", () => {
    const all = messages(300, varied);
    for (const hit of [100, 280, 296]) {
      const ref = createRef<MacMessageListHandle>();
      const around = all.filter(({ id }) => Math.abs(Number(id.slice(1)) - hit) <= 40);
      mount(thread(around, { ref, resetKey: "chat" } as object), 600, (stage) => {
        stage.frames(4);
        act(() => { ref.current!.scrollToIndex({ index: around.findIndex(({ id }) => id === `m${hit}`), viewPosition: 0.5, animated: false }); });
        stage.frames(4);
        const newest = [{ id: "sent", h: 44 }, ...all.slice(0, 50)];
        stage.render(thread(newest, { ref, resetKey: "chat:latest" } as object));
        expect(stage.below(), `before any scroll, from a hit at m${hit}`).toBe(0);
        act(() => { ref.current!.scrollToOffset({ offset: 0, animated: true }); });
        stage.frames(60);
        expect(stage.below()).toBe(0);
        expect(stage.row("sent")!.bottom).toBe(600);
        // Each message still sits on top of the next one.
        for (let i = 0; stage.row(newest[i + 1]!.id) && stage.row(newest[i]!.id)!.top > 0; i++) {
          expect(stage.row(newest[i + 1]!.id)!.bottom, `${newest[i + 1]!.id}, from a hit at m${hit}`).toBe(stage.row(newest[i]!.id)!.top);
        }
      });
    }
  });

  test("a found message ends up on screen, however tall the ones around it turn out to be", () => {
    for (const animated of [false, true]) {
      const ref = createRef<MacMessageListHandle>();
      const items = messages(100, varied);
      mount(thread(items, { ref } as object), 600, (stage) => {
        stage.frames(4);
        act(() => { ref.current!.scrollToIndex({ index: items.findIndex(({ id }) => id === "m40"), viewPosition: 0.5, animated }); });
        stage.frames(60);
        const found = stage.row("m40")!;
        expect(found.top).toBeGreaterThan(200);
        expect(found.bottom).toBeLessThan(400);
      });
    }
  });

  test("the wheel takes over from a scroll that is still under way", () => {
    const ref = createRef<MacMessageListHandle>();
    const items = messages(100, varied);
    mount(thread(items, { ref } as object), 600, (stage) => {
      stage.frames(4);
      stage.wheel(-8000);
      stage.frames(4);
      act(() => { ref.current!.scrollToOffset({ offset: 0, animated: true }); });
      stage.frames(3);
      stage.wheel(-300);
      stage.frames(30);
      expect(stage.below()).toBeGreaterThan(2000);
    });
  });
});

test("only the wheel counts as a scroll by hand, so opening a conversation doesn't flash the floating date", () => {
  let begun = 0;
  let ended = 0;
  const props = { onScrollBeginDrag: () => { begun++; }, onScrollEndDrag: () => { ended++; }, onViewableItemsChanged: () => undefined };
  mount(thread(messages(40), props), 600, (stage) => {
    stage.frames(4);
    expect([begun, ended]).toEqual([0, 0]);
    stage.wheel(-100);
    stage.frames(2);
    expect([begun, ended]).toEqual([1, 1]);
  });
});
