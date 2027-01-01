import type { Page, Route } from "@playwright/test";
import { expect, test } from "../fixtures/desk";
import { fixtureConversationId } from "../../shared/fixture-ids";

/** Answers for the files whose name matches one of `files`, from now on. */
const answerFor = (page: Page, files: string[], answer: (route: Route) => Promise<void> | void) =>
  page.route((url) => files.some((file) => decodeURIComponent(url.pathname).includes(`/${file}-`)) && url.pathname.endsWith(".js"), answer);
const unreachable = (route: Route) => route.abort("internetdisconnected");

/** Holds back every request for the files until `release` runs, or only those made before `answerNew`. */
async function holdBack(page: Page, ...files: string[]): Promise<{ answerNew: () => void; release: () => void }> {
  const gate = Promise.withResolvers<void>();
  let holds = true;
  await answerFor(page, files, async (route) => {
    if (holds) await gate.promise;
    await route.continue();
  });
  return { answerNew: () => { holds = false; }, release: gate.resolve };
}

/** Counts how often each file's modules are handed to Metro; returns those that were handed over more than once. */
async function noteRuns(page: Page): Promise<() => Promise<string[]>> {
  await page.addInitScript(() => {
    type Define = (factory: unknown, id: number, ...rest: unknown[]) => void;
    const runs = new Map<number, number>();
    let define: Define | undefined;
    const counted: Define = (factory, id, ...rest) => {
      runs.set(id, (runs.get(id) ?? 0) + 1);
      define!(factory, id, ...rest);
    };
    Object.defineProperty(window, "__d", { configurable: true, get: () => define && counted, set: (next: Define) => { define = next; } });
    Object.assign(window, { moduleRuns: runs });
  });
  return () => page.evaluate(() => {
    const { moduleRuns } = window as unknown as { moduleRuns: Map<number, number> };
    if (!moduleRuns.size) throw new Error("No module was counted");
    return [...moduleRuns].filter(([, count]) => count > 1).map(([id, count]) => `module ${id}: ${count} times`);
  });
}

// The More views menu stands for every menu: they all open through the same code.
const MENU = "dropdown-listbox";
/** What every late file shares. */
const SHARED = "__common";
const NO_MENU = "Couldn't open the menu. Try again.";
const view = (page: Page) => page.getByRole("button", { name: /^More views/ });
const menu = (page: Page) => page.getByRole("listbox", { name: "More views" });

/** The place in the open menu of the row the keys are on, and of the one that is chosen. */
const rows = (page: Page) => menu(page).evaluate((list) => {
  const options = [...list.querySelectorAll('[role="option"]')];
  return {
    lit: options.findIndex((option) => option.id === list.getAttribute("aria-activedescendant")),
    chosen: options.findIndex((option) => option.getAttribute("aria-selected") === "true"),
  };
});

async function openInbox(page: Page): Promise<void> {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
}

/** The menu is there, under its button, with the keys on the chosen row, or the first when the open view is a tab; an arrow moves them by one row. */
async function menuWorks(page: Page): Promise<void> {
  await expect(menu(page)).toBeVisible();
  const { lit, chosen } = await rows(page);
  const start = Math.max(chosen, 0);
  expect(lit).toBe(start);
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => (await rows(page)).lit).toBe(start + 1);
  const [button, list] = [(await view(page).boundingBox())!, (await menu(page).boundingBox())!];
  expect(Math.abs(list.x - button.x)).toBeLessThan(8);
  expect(Math.abs(list.y - (button.y + button.height))).toBeLessThan(12);
}

for (const files of [[MENU], [SHARED], [SHARED, MENU]]) {
  const which = files.join(" and ");

  test(`a menu whose code can't be reached says so, and the next press opens it once the connection is back (${which})`, async ({ desk: { page } }) => {
    await answerFor(page, files, unreachable);
    await openInbox(page);
    const at = page.url();
    await view(page).click();
    await expect(page.getByText(NO_MENU)).toBeVisible();
    await expect(menu(page)).toHaveCount(0);
    // The arrows stay with the button that was pressed; they don't move on to the next conversation. This one asks for the
    // menu again, and a press before that has failed would only join it.
    const failsAgain = page.waitForEvent("requestfailed");
    await page.keyboard.press("ArrowDown");
    await failsAgain;
    await expect(view(page)).toBeFocused();
    expect(page.url()).toBe(at);

    await page.unrouteAll();
    await page.keyboard.press("Enter");
    await menuWorks(page);
    await page.keyboard.press("Enter");
    await expect(menu(page)).toHaveCount(0);
    await expect(view(page)).toBeFocused();
  });

  test(`a menu whose code never comes says so after ten seconds, and the next press asks anew; the old answer changes nothing (${which})`, async ({ desk: { page } }) => {
    const twice = await noteRuns(page);
    const { answerNew, release } = await holdBack(page, ...files);
    await openInbox(page);
    await view(page).click();
    await expect(page.getByText(NO_MENU)).toBeVisible({ timeout: 11_000 });
    answerNew();
    await view(page).click();
    await menuWorks(page);
    release();
    await page.waitForTimeout(1000);
    await expect(menu(page)).toBeVisible();
    expect(await twice()).toEqual([]);
  });
}

test("a menu whose code is late opens in its place once it is there, and the first arrow moves by one row", async ({ desk: { page } }) => {
  const { release } = await holdBack(page, MENU);
  await openInbox(page);
  const at = page.url();
  await view(page).click();
  await page.waitForTimeout(1500);
  await expect(menu(page)).toHaveCount(0);
  await page.keyboard.press("ArrowDown");
  expect(page.url()).toBe(at);
  release();
  await menuWorks(page);
  await expect(page.getByText(NO_MENU)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
});

test("a menu whose code comes after the message doesn't open by itself, and the next press opens it", async ({ desk: { page } }) => {
  const { release } = await holdBack(page, MENU);
  await openInbox(page);
  await view(page).click();
  await expect(page.getByText(NO_MENU)).toBeVisible({ timeout: 12_000 });
  release();
  await page.waitForTimeout(1000);
  await expect(menu(page)).toHaveCount(0);
  await view(page).click();
  await menuWorks(page);
});

const HERS = "+16195550101";
/** What the made-up conversation holds, oldest first. */
const HELD = ["The venue walkthrough is confirmed.", "Can you send the final arrival time?"];

const alex = (page: Page) => page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" });
const failed = (page: Page) => page.getByText("Couldn't load this page").filter({ visible: true }).first();
const tryAgain = (page: Page) => page.getByRole("button", { name: "Try again" }).filter({ visible: true }).first().click();

/** The messages on screen, from top to bottom. */
const messages = (page: Page) => page.getByTestId("message-bubble").evaluateAll((all) => all
  .map((each) => ({ top: each.getBoundingClientRect().top, text: (each.getAttribute("aria-label") ?? "").replace(/^[^:]*: /, "") }))
  .toSorted((a, b) => a.top - b.top).map(({ text }) => text));

/** Notes every order the messages stand in, on every frame of every load of the page. */
async function noteOrders(page: Page): Promise<() => Promise<string[][]>> {
  await page.addInitScript(() => {
    const seen = new Set<string>();
    Object.assign(window, { ordersSeen: seen });
    const look = (): void => {
      const all = [...document.querySelectorAll('[data-testid="message-bubble"]')]
        .map((each) => ({ top: each.getBoundingClientRect().top, text: (each.getAttribute("aria-label") ?? "").replace(/^[^:]*: /, "") }))
        .toSorted((a, b) => a.top - b.top).map(({ text }) => text);
      if (all.length) seen.add(JSON.stringify(all));
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  return () => page.evaluate(async () => {
    // What is on screen now is noted with the next frame.
    await new Promise((drawn) => { requestAnimationFrame(() => requestAnimationFrame(drawn)); });
    return [...(window as unknown as { ordersSeen: Set<string> }).ordersSeen].map((order) => JSON.parse(order) as string[]);
  });
}

/** Every order seen is `expected`, or part of it while the rest was still being read. */
function expectInOrder(seen: string[][], expected: string[]): void {
  expect(seen.length).toBeGreaterThan(0);
  for (const order of seen) expect(order).toEqual(expected.filter((text) => order.includes(text)));
}

const THREAD = "thread-view";

for (const files of [[THREAD], [SHARED], [SHARED, THREAD]]) {
  const which = files.join(" and ");

  test(`a conversation whose code can't be reached shows none of its messages, and all of them in order after Try again (${which})`, async ({ desk }) => {
    const { page } = desk;
    const orders = await noteOrders(page);
    await desk.receive(desk.chats.needs, "Before the line went", HERS);
    await answerFor(page, files, unreachable);
    await openInbox(page);
    await alex(page).click();
    await expect(failed(page)).toBeVisible();
    await desk.receive(desk.chats.needs, "While the line was gone", HERS);
    await expect(alex(page)).toContainText("While the line was gone");
    await expect(page.getByTestId("message-bubble")).toHaveCount(0);

    await page.unrouteAll();
    await tryAgain(page);
    const expected = [...HELD, "Before the line went", "While the line was gone"];
    await expect.poll(() => messages(page)).toEqual(expected);
    expectInOrder(await orders(), expected);
  });

  test(`a conversation whose code never comes says so after ten seconds, and Try again asks anew; the old answer changes nothing (${which})`, async ({ desk: { page } }) => {
    const twice = await noteRuns(page);
    const { answerNew, release } = await holdBack(page, ...files);
    await openInbox(page);
    await alex(page).click();
    await expect(failed(page)).toBeVisible({ timeout: 11_000 });
    await expect(page.getByTestId("message-bubble")).toHaveCount(0);
    answerNew();
    await tryAgain(page);
    await expect.poll(() => messages(page)).toEqual(HELD);
    release();
    await page.waitForTimeout(1000);
    expect(await messages(page)).toEqual(HELD);
    expect(await twice()).toEqual([]);
  });

  test(`a conversation whose code comes after the message doesn't open by itself, and Try again shows it (${which})`, async ({ desk: { page } }) => {
    const twice = await noteRuns(page);
    const { release } = await holdBack(page, ...files);
    await openInbox(page);
    await alex(page).click();
    await expect(failed(page)).toBeVisible({ timeout: 11_000 });
    release();
    await page.waitForTimeout(1500);
    await expect(failed(page)).toBeVisible();
    await expect(page.getByTestId("message-bubble")).toHaveCount(0);
    await tryAgain(page);
    await expect.poll(() => messages(page)).toEqual(HELD);
    expect(await twice()).toEqual([]);
  });
}

test("a conversation says so ten seconds after the press, also when the shared code came late and its own never does", async ({ desk: { page } }) => {
  const shared = await holdBack(page, SHARED);
  await holdBack(page, THREAD);
  await openInbox(page);
  await alex(page).click();
  const pressed = Date.now();
  await page.waitForTimeout(6000);
  shared.release();
  await expect(failed(page)).toBeVisible({ timeout: 12_000 });
  expect(Date.now() - pressed).toBeLessThan(11_000);
});

/** The made-up backend's client takes this flag for its connection. It outlives a reload, which needs the real network. */
async function deviceSwitch(page: Page): Promise<(online: boolean) => Promise<void>> {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "onLine", { configurable: true, get: () => localStorage.getItem("verify.offline") !== "1" });
  });
  return (online) => page.evaluate((on) => {
    localStorage.setItem("verify.offline", on ? "0" : "1");
    dispatchEvent(new Event(on ? "online" : "offline"));
  }, online);
}

/** How many sends this device keeps for later. */
const kept = (page: Page) => page.evaluate(() => new Promise<number>((resolve, reject) => {
  const request = indexedDB.open("comma-copy", 1);
  request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
  request.onsuccess = () => {
    const keys = request.result.transaction("secrets").objectStore("secrets").getAllKeys();
    keys.onerror = () => reject(keys.error ?? new Error("getAllKeys failed"));
    keys.onsuccess = () => {
      request.result.close();
      resolve(keys.result.map(String).filter((key) => key.startsWith("imsg.pendingSend.v1:")).length);
    };
  };
}));

for (const how of ["is late", "can't be reached"] as const) for (const sent of ["still waiting", "sent meanwhile"] as const) {
  test(`a message ${sent} is in its place, once, when the conversation's code ${how}`, async ({ desk }) => {
    const { page } = desk;
    const orders = await noteOrders(page);
    const setOnline = await deviceSwitch(page);
    await desk.receive(desk.chats.needs, "Before the send", HERS);
    await openInbox(page);
    await alex(page).click();
    await expect.poll(() => messages(page)).toEqual([...HELD, "Before the send"]);
    await setOnline(false);
    const composer = page.getByPlaceholder("iMessage");
    await composer.fill("Sent without a line");
    await composer.press("Enter");
    await expect(page.getByText("Waiting to send")).toBeVisible();
    await expect.poll(() => kept(page)).toBe(1);

    let release = (): void => undefined;
    if (how === "is late") ({ release } = await holdBack(page, THREAD));
    else await answerFor(page, [THREAD], unreachable);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(alex(page)).toBeVisible();
    if (!page.url().includes("/c/")) await alex(page).click();
    if (how === "is late") await expect(page.getByRole("progressbar").filter({ visible: true })).not.toHaveCount(0);
    else await expect(failed(page)).toBeVisible();
    await expect(page.getByTestId("message-bubble")).toHaveCount(0);

    const expected = [...HELD, "Before the send", "Sent without a line"];
    const stored = async () => {
      const response = await desk.request.post("/__fixture/convex", {
        data: { name: "comma/queries:listMessages", args: { conversationId: fixtureConversationId(desk.chats.needs), paginationOpts: { numItems: 50, cursor: null } } },
      });
      return ((await response.json()) as { page: Array<{ guid: string; text: string }> }).page
        .filter(({ text }) => text === "Sent without a line").map(({ guid }) => guid.slice(0, 4));
    };
    if (sent === "sent meanwhile") {
      await setOnline(true);
      await expect.poll(stored).toEqual(["out-"]);
      await desk.receive(desk.chats.needs, "After the send", HERS);
      expected.push("After the send");
    }

    if (how === "is late") release();
    else {
      await page.unrouteAll();
      await tryAgain(page);
    }
    await expect.poll(() => messages(page)).toEqual(expected);
    if (sent === "still waiting") {
      await expect(page.getByText("Waiting to send")).toBeVisible();
      await setOnline(true);
      await expect.poll(stored).toEqual(["out-"]);
    }
    await expect(page.getByText("Waiting to send")).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(await messages(page)).toEqual(expected);
    expectInOrder(await orders(), expected);
  });
}
