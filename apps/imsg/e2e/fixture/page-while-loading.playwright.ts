import type { Locator, Page, Route } from "@playwright/test";
import { expect, test } from "../fixtures/desk";
import { fixtureConversationId } from "../../shared/fixture-ids";

const SIZES = { laptop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;
type Size = keyof typeof SIZES;

/** The pages whose code is asked for when they are opened: from where, by which press, in which files, and what they show. */
const PAGES = {
  Contacts: {
    from: "/", files: /contacts-workspace/, shows: (page: Page) => page.getByText("Night Shift Collective"),
    press: (page: Page, size: Size) => size === "phone" ? page.getByTestId("phone-tab-bar").getByRole("tab", { name: "Contacts" }) : page.getByRole("button", { name: "Contacts", exact: true }),
  },
  Mail: {
    from: "/", files: /mail-workspace/, shows: (page: Page) => page.getByTestId("mail-row"),
    press: (page: Page, size: Size) => size === "phone" ? page.getByTestId("phone-tab-bar").getByRole("tab", { name: /^Mail/ }) : page.getByRole("button", { name: "Mail", exact: true }),
  },
  "a conversation": {
    from: "/", files: /thread-view|conversationId/, shows: (page: Page) => page.getByTestId("thread-message-list"),
    press: (page: Page) => page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }),
  },
  "Ask the agent": {
    from: `/c/${fixtureConversationId("iMessage;-;+16195550101")}`, files: /\/agent/, shows: (page: Page) => page.getByRole("textbox", { name: /agent/i }),
    press: (page: Page) => page.getByRole("button", { name: "Ask the agent" }),
  },
} as const satisfies Record<string, { from: string; files: RegExp; shows: (page: Page) => Locator; press: (page: Page, size: Size) => Locator }>;
type Name = keyof typeof PAGES;

/** Opens the place the page is opened from, with `answer` for the page's own files. */
async function before(page: Page, name: Name, size: Size, answer: (route: Route) => Promise<void> | void): Promise<void> {
  const { from, files } = PAGES[name];
  await page.setViewportSize(SIZES[size]);
  await page.route((url) => url.pathname.endsWith(".js") && files.test(decodeURIComponent(url.pathname)), answer);
  await page.goto(from, { waitUntil: "domcontentloaded" });
  await expect((from === "/" ? page.getByTestId("conversation-row") : page.getByTestId("thread-message-list")).first()).toBeVisible();
}

/** The way to go on: the sidebar's or the phone's bar, or the way back. */
const WAY_OUT = '[aria-label="Workspaces"], [data-testid="phone-tab-bar"], [aria-label="Back"]';
const wayOut = (page: Page) => page.locator(WAY_OUT);

/** Counts, on every frame from now on, how long the window is empty: next to no text in it, no spinner and no way out. */
async function watch(page: Page): Promise<() => Promise<number>> {
  await page.evaluate((something) => {
    const seen = { white: 0 };
    Object.assign(window, { seen });
    let last = performance.now();
    let blank = false;
    const look = (now: number): void => {
      if (blank) seen.white += now - last;
      last = now;
      blank = document.body.innerText.trim().length < 15 &&
        ![...document.querySelectorAll(something)].some((each) => each.checkVisibility({ visibilityProperty: true }));
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, `[role="progressbar"], ${WAY_OUT}`);
  return async () => Math.round(await page.evaluate(() => (window as unknown as { seen: { white: number } }).seen.white));
}

const visible = (locator: Locator) => locator.filter({ visible: true }).first();
/** What a release that took the file away leaves: the server's answer for a path it doesn't know. */
const takenAway = (route: Route) => route.continue({ url: route.request().url().replace(/[0-9a-f]{32}(?=\.js)/, "0".repeat(32)) });

for (const size of ["laptop", "phone"] as const) for (const name of Object.keys(PAGES) as Name[]) {
  const { press, shows } = PAGES[name];

  test(`${name} whose code is late never leaves the window empty, ${size}`, async ({ desk: { page } }) => {
    const opened = Promise.withResolvers<void>();
    await before(page, name, size, async (route) => {
      await opened.promise;
      await route.continue();
    });
    const white = await watch(page);
    await press(page, size).click();
    await page.waitForTimeout(1500);
    // By now the page has its own place, empty but for a spinner, and there is a way to go on.
    await expect(visible(wayOut(page))).toBeVisible();
    await expect(page.getByRole("progressbar").filter({ visible: true })).not.toHaveCount(0);
    opened.resolve();
    await expect(visible(shows(page))).toBeVisible();
    await expect(page.getByText("Couldn't load this page")).toHaveCount(0);
    expect(await white()).toBe(0);
  });

  test(`${name} whose code a release took away says so in a tab left open, and Reload opens it, ${size}`, async ({ desk: { page } }) => {
    await before(page, name, size, takenAway);
    const white = await watch(page);
    await press(page, size).click();
    await expect(visible(page.getByText("Couldn't load this page"))).toBeVisible();
    await expect(visible(wayOut(page))).toBeVisible();
    expect(await white()).toBe(0);
    await page.unrouteAll();
    await visible(page.getByRole("button", { name: "Reload" })).click();
    if (name === "Ask the agent" && size === "laptop") await press(page, size).click();
    await expect(visible(shows(page))).toBeVisible();
  });
}

for (const [name, size] of [["Contacts", "laptop"], ["Ask the agent", "phone"]] as const) {
  const { press, shows } = PAGES[name];

  test(`${name} whose code never comes says so after ten seconds, and Try again opens it, ${size}`, async ({ desk: { page } }) => {
    let answers = false;
    let silent = 0;
    await before(page, name, size, async (route) => {
      if (answers) return await route.continue();
      silent++;
    });
    const white = await watch(page);
    await press(page, size).click();
    await page.waitForTimeout(8000);
    await expect(page.getByText("Couldn't load this page")).toHaveCount(0);
    await expect(visible(page.getByText("Couldn't load this page"))).toBeVisible();
    expect(silent).toBeGreaterThan(0);
    answers = true;
    await visible(page.getByRole("button", { name: "Try again" })).click();
    await expect(visible(shows(page))).toBeVisible();
    await expect(page.getByText("Couldn't load this page")).toHaveCount(0);
    expect(await white()).toBe(0);
  });
}

test("a page that can't be reached can be left, and is opened by the next press once the connection is back", async ({ desk: { page } }) => {
  await before(page, "Ask the agent", "phone", (route) => route.abort("internetdisconnected"));
  const { press, shows } = PAGES["Ask the agent"];
  await press(page).click();
  await expect(visible(page.getByText("Couldn't load this page"))).toBeVisible();
  await visible(page.getByRole("button", { name: "Back" })).click();
  await expect(visible(page.getByTestId("thread-message-list"))).toBeVisible();
  await page.unrouteAll();
  await press(page).click();
  await expect(visible(shows(page))).toBeVisible();
});

test("New message whose code is late or can't be reached leaves the window as it was, laptop", async ({ desk: { page } }) => {
  await page.setViewportSize(SIZES.laptop);
  const opened = Promise.withResolvers<void>();
  await page.route("**/new-chat-content-*.js", async (route) => {
    await opened.promise;
    await route.abort("internetdisconnected");
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  const pane = () => page.getByRole("main").filter({ visible: true }).evaluate((main) => Math.round(main.getBoundingClientRect().width));
  const wide = await pane();
  await page.getByRole("button", { name: "New message" }).filter({ visible: true }).first().click();
  await page.waitForTimeout(300);
  expect(await pane()).toBe(wide);
  opened.resolve();
  await expect(visible(page.getByText("Couldn't load this page"))).toBeVisible();
  expect(await pane()).toBe(wide);
  await page.keyboard.press("Escape");
  await expect(page.getByText("Couldn't load this page")).toHaveCount(0);
});
