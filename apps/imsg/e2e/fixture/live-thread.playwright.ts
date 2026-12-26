import type { Page } from "@playwright/test";
import { expect, openView, test, unfoldToday } from "../fixtures/desk";
import { fixtureConversationId } from "../../shared/fixture-ids";

const NINA_ADDRESS = "+16195550201";
const NINA = `iMessage;-;${NINA_ADDRESS}`;

/** Holds every messages fetch for `chatGuid` until the returned release runs. */
async function holdThreadFetches(page: Page, chatGuid: string): Promise<() => void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/__fixture/convex", async (route) => {
    const body = route.request().postDataJSON() as { name: string; args: { conversationId?: string } };
    if (body.name !== "comma/queries:listMessages" || body.args.conversationId !== fixtureConversationId(chatGuid)) {
      return route.continue();
    }
    await gate;
    await route.continue();
  });
  return release;
}

for (const history of ["opened earlier", "never opened"] as const) {
  test(`a message seen in the sidebar is in the thread before its fetch lands: chat ${history}`, async ({ desk }) => {
    const page = desk.page;
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await unfoldToday(page);
    const rows = page.getByTestId("conversation-row");
    const thread = page.getByTestId("thread-view");
    const nina = rows.filter({ hasText: "Nina Park" });
    if (history === "opened earlier") {
      await nina.click();
      await expect(thread.getByText("Any update when you get a chance?", { exact: true })).toBeVisible();
    }
    await rows.filter({ hasText: "Alex Rivera" }).click();
    await expect(thread.getByText("Can you send the final arrival time?", { exact: true })).toBeVisible();

    const inbound = `Production signed off (${history})`;
    await desk.receive(NINA, inbound, NINA_ADDRESS);
    await expect(nina).toContainText(inbound);

    const release = await holdThreadFetches(page, NINA);
    try {
      await nina.click();
      await expect(thread.getByText(inbound, { exact: true })).toBeVisible({ timeout: 3_000 });
      release();
      await expect(thread.getByText("Following up on Nina's plan.", { exact: true })).toBeVisible();
      await expect(thread.getByText(inbound, { exact: true })).toHaveCount(1);
    } finally {
      release();
    }
  });
}

test("Convex updates edit and retract a confirmed send without reviving its optimistic row", async ({ desk }) => {
  const page = desk.page;
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openView(page, "All");
  await page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).click();
  const thread = page.getByTestId("thread-view");
  const composer = page.getByPlaceholder("iMessage");
  await composer.fill("A live query send");
  await composer.press("Enter");
  await expect(thread.getByText("A live query send", { exact: true })).toHaveCount(1);
  let guid = "";
  await expect.poll(async () => {
    const response = await desk.request.post("/__fixture/convex", {
      data: { name: "comma/queries:listMessages", args: { conversationId: fixtureConversationId(desk.chats.needs), paginationOpts: { numItems: 100, cursor: null } } },
    });
    const { page: messages } = await response.json() as { page: Array<{ guid: string; text: string }> };
    guid = messages.find((message) => message.text === "A live query send")?.guid ?? "";
    return guid;
  }).toMatch(/^out-/);
  const command = async (payload: { kind: string; messageGuid: string; text?: string; reaction?: string; remove?: boolean }) => {
    const result = await desk.request.post("/__fixture/convex", {
      data: { name: "comma/outbox:enqueue", args: { conversationId: fixtureConversationId(desk.chats.needs),
        clientKey: `live-${payload.kind}`, payload } },
    });
    expect(result.ok()).toBe(true);
  };
  await command({ kind: "edit", messageGuid: guid, text: "Edited in Convex" });
  await expect(thread.getByText("Edited in Convex", { exact: true })).toHaveCount(1);
  await expect(thread.getByText("A live query send", { exact: true })).toHaveCount(0);
  await command({ kind: "react", messageGuid: guid, reaction: "like", remove: false });
  await expect(thread.getByText("👍", { exact: true })).toBeVisible();
  await command({ kind: "unsend", messageGuid: guid });
  await expect(thread.getByText("Edited in Convex", { exact: true })).toHaveCount(0);
  await expect(thread.getByText("A live query send", { exact: true })).toHaveCount(0);
});

interface RowsSeen {
  /** Frames in which a message was new or had changed its height. */
  looks: number;
  /** The widest gap or overlap between two messages, in pixels. */
  worst: number;
  /** Draws the list made before the paint, to put a height right. */
  draws: number;
  /** How often the browser put off a size change to the next frame. */
  loops: number;
  /** Every width the messages were shown at. */
  widths: number[];
}

/**
 * Watches the messages of the open thread at the moment before each paint. Size observers run after the layout, in the
 * order they were made, and then the frame is painted. The list's own came first, so a later one sees the messages where
 * the reader does. Call it before the page loads.
 */
async function watchMessages(page: Page): Promise<{ seen(): Promise<RowsSeen>; reset(): Promise<void> }> {
  await page.addInitScript(() => {
    const seen = { looks: 0, worst: 0, draws: 0, loops: 0, widths: [] as number[] };
    (window as unknown as { __rows: typeof seen }).__rows = seen;
    const LIST = '[data-testid="thread-message-list"]';
    const Real = window.ResizeObserver;
    const changes = new MutationObserver(() => undefined);
    window.ResizeObserver = class extends Real {
      constructor(run: ResizeObserverCallback) {
        super((entries, self) => {
          const list = entries.map(({ target }) => target.matches("[data-mac-row-key]") ? target.closest(LIST) : null).find(Boolean);
          if (!list) return run(entries, self);
          // What the list draws before this callback returns is a draw that the reader's frame waits for.
          changes.observe(list, { childList: true, subtree: true, attributes: true });
          run(entries, self);
          if (changes.takeRecords().length > 0) seen.draws++;
          changes.disconnect();
        });
      }
    };
    window.addEventListener("error", (event) => { if (event.message.includes("ResizeObserver loop")) seen.loops++; });

    const look = (): void => {
      const rows = [...document.querySelectorAll(`${LIST} [data-mac-row-key]`)].map((row) => row.getBoundingClientRect()).sort((x, y) => x.top - y.top);
      seen.looks++;
      for (const { width } of rows) if (width > 0 && !seen.widths.includes(Math.round(width))) seen.widths.push(Math.round(width));
      for (let i = 1; i < rows.length; i++) seen.worst = Math.max(seen.worst, Math.abs(Math.round(rows[i]!.top - rows[i - 1]!.bottom)));
    };
    // One for each list, made with its first message, which is after the list made its own.
    const last = new WeakMap<Element, ResizeObserver>();
    const known = new WeakSet<Element>();
    new MutationObserver(() => {
      for (const row of document.querySelectorAll(`${LIST} [data-mac-row-key]`)) {
        if (known.has(row)) continue;
        known.add(row);
        const list = row.closest(LIST)!;
        if (!last.has(list)) last.set(list, new Real(look));
        last.get(list)!.observe(row);
      }
    }).observe(document, { childList: true, subtree: true });
  });
  return {
    seen: () => page.evaluate(() => ({ ...(window as unknown as { __rows: RowsSeen }).__rows })),
    reset: () => page.evaluate(() => { Object.assign((window as unknown as { __rows: RowsSeen }).__rows, { looks: 0, worst: 0, draws: 0, loops: 0, widths: [] }); }),
  };
}

const long = (i: number) => `Long ${i}. ${"Made-up words that wrap over several lines. ".repeat(8)}`;

test("the next conversation opens without a second draw for a message's height, and a send leaves no gap in any frame", async ({ desk }) => {
  const page = desk.page;
  for (let i = 1; i <= 8; i++) await desk.receive(desk.chats.needs, i % 4 === 0 ? long(i) : `Short ${i}`, "+16195550101");
  await desk.receive(NINA, long(1), NINA_ADDRESS);
  const rows = await watchMessages(page);
  await page.goto(`/c/${fixtureConversationId(NINA)}`, { waitUntil: "domcontentloaded" });
  const list = page.getByTestId("thread-message-list");
  await expect(list.getByText(/^Long 1\./)).toBeInViewport();
  await openView(page, "All");
  await page.waitForTimeout(500);
  const first = await rows.seen();
  expect(first.worst, "pixels between two messages as the first conversation opened").toBe(0);
  expect(first.widths, "widths its messages were shown at").toHaveLength(1);

  await rows.reset();
  await page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).click();
  await expect(list.getByText(/^Long 8\./)).toBeInViewport();
  // The line above the first message not answered yet. It goes with the send, and every message below it moves up.
  await expect(list.getByText("9 since your reply", { exact: true })).toBeAttached();
  await page.waitForTimeout(500);
  const opened = await rows.seen();
  expect(opened.looks).toBeGreaterThan(0);
  expect(opened.worst, "pixels between two messages while it opened").toBe(0);
  expect(opened.widths, "widths its messages were shown at").toHaveLength(1);
  expect(opened.draws, "draws made to put a height right while it opened").toBe(0);

  await rows.reset();
  const composer = page.getByPlaceholder("iMessage");
  await composer.fill("On my way");
  await composer.press("Enter");
  await expect(list.getByText("On my way", { exact: true })).toBeInViewport();
  await expect(list.getByText("Sent", { exact: true })).toBeInViewport();
  await expect(list.getByText(/since your reply$/)).toHaveCount(0);
  const sent = await rows.seen();
  expect(sent.looks, "times a message changed its height").toBeGreaterThan(1);
  expect(sent.worst, "pixels between two messages, in the worst frame of the send").toBe(0);
});

test("messages that all change height together, as the window gets narrower and wider, show no gap either", async ({ desk }) => {
  const page = desk.page;
  for (let i = 1; i <= 24; i++) await desk.receive(desk.chats.needs, long(i), "+16195550101");
  const rows = await watchMessages(page);
  await page.goto(`/c/${fixtureConversationId(desk.chats.needs)}`, { waitUntil: "domcontentloaded" });
  const list = page.getByTestId("thread-message-list");
  await expect(list.getByText(/^Long 24\./)).toBeInViewport();
  // It moves on to the oldest unread message by itself.
  const message = list.getByText(/^Long 3\./);
  await expect(message).toBeInViewport();
  await page.waitForTimeout(500);
  const height = () => message.evaluate((text) => text.getBoundingClientRect().height);
  const wide = await height();
  await rows.reset();
  await page.setViewportSize({ width: 900, height: 900 });
  await expect.poll(height).toBeGreaterThan(wide);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(height).toBe(wide);
  await page.waitForTimeout(200);
  const seen = await rows.seen();
  expect(seen.looks).toBeGreaterThan(1);
  expect(seen.worst, "pixels between two messages, in the worst frame").toBe(0);
});
