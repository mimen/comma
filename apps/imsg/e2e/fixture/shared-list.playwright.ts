import type { Page } from "@playwright/test";
import { expect, openView, test } from "../fixtures/desk";

/** The names of the app's script files, in the order the page asks for them. */
function scriptsAsked(page: Page): string[] {
  const asked: string[] = [];
  page.on("request", (request) => {
    const name = request.url().match(/\/_expo\/static\/js\/web\/(.+)-[0-9a-f]{32}\.js$/)?.[1];
    if (name) asked.push(name);
  });
  return asked;
}

async function openConversation(page: Page): Promise<void> {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openView(page, "All");
  await page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).click();
  await expect(page.getByTestId("thread-view").getByText("Can you send the final arrival time?", { exact: true })).toBeVisible();
}

test("a conversation never asks for the toolkit's list, and the + menu does", async ({ desk }) => {
  const page = desk.page;
  const asked = scriptsAsked(page);
  await openConversation(page);
  // What a conversation loads after itself has been asked for by then.
  await expect.poll(() => asked).toContain("tapback-tray");
  expect(asked).not.toContain("toolkit-list");

  await page.getByRole("button", { name: "Add attachment" }).click();
  await expect.poll(() => asked).toContain("toolkit-list");
});

// The file itself is held back, not the browser's whole network slowed down. That also slows the made-up server's polls,
// which the app doesn't have. They then take every connection there is, and no script gets through.
for (const when of ["before", "after"] as const) {
  test(`the contact picker opens on the press ${when} its list has come, and finds a typed name`, async ({ desk }) => {
    const page = desk.page;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(/\/toolkit-list-[0-9a-f]+\.js/, async (route) => { await held; await route.continue(); });
    await openConversation(page);
    const asked = page.waitForRequest(/\/toolkit-list-[0-9a-f]+\.js/);
    await page.getByRole("button", { name: "Add attachment" }).click();
    const file = await asked;
    if (when === "after") {
      release();
      await (await file.response())?.finished();
    }
    await page.getByText("Contact", { exact: true }).click();
    const picker = page.getByText("Send Contact", { exact: true }).locator("..");
    await expect(picker).toBeVisible();
    await picker.getByPlaceholder("Search contacts").fill("Nina");
    release();
    await picker.getByText("Nina Park", { exact: true }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Remove attachment" })).toBeVisible();
  });
}

for (const { name, file, search, list } of [
  { name: "Mail", file: "mail-workspace", search: "Search mail", list: "mail-list" },
  { name: "Contacts", file: "contacts-workspace", search: "Search contacts", list: "contacts-list-scroll" },
]) {
  test(`${name} asks for the list together with itself, and is never on screen without it`, async ({ desk }) => {
    const page = desk.page;
    await openConversation(page);
    let listAsked = (): void => undefined;
    const both = new Promise<void>((resolve) => { listAsked = resolve; });
    // The screen's own file waits for the list to be asked for. If the list came after the screen, neither would arrive.
    await page.route(new RegExp(`/${file}-[0-9a-f]+\\.js`), async (route) => { await both; await route.continue(); });
    await page.route(/\/toolkit-list-[0-9a-f]+\.js/, async (route) => {
      listAsked();
      await new Promise((resolve) => setTimeout(resolve, 400));
      await route.continue();
    });
    await page.evaluate(([field, testId]) => {
      const frames = { screen: 0, bare: 0 };
      (window as unknown as { __frames: typeof frames }).__frames = frames;
      const look = (): void => {
        if (document.querySelector(`[placeholder^="${field}"], [aria-label^="${field}"]`)) {
          frames.screen++;
          if (!document.querySelector(`[data-testid="${testId}"], [role="progressbar"]`)) frames.bare++;
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    }, [search, list] as const);
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page.getByTestId(list)).toBeVisible();
    const frames = await page.evaluate(() => (window as unknown as { __frames: { screen: number; bare: number } }).__frames);
    expect(frames.screen).toBeGreaterThan(0);
    expect(frames.bare, "frames of the screen without its list").toBe(0);
  });
}

test("Search opened by its address asks for the list too", async ({ desk }) => {
  const page = desk.page;
  const asked = scriptsAsked(page);
  await page.goto("/search?query=Alex", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Alex Rivera", { exact: true }).first()).toBeVisible();
  expect(asked).toContain("toolkit-list");
});
