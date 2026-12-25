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

for (const pause of [0, 250, 700]) {
  test(`on a slow network the contact picker opens on the press and finds a typed name, ${pause} ms after its menu`, async ({ desk }) => {
    const page = desk.page;
    await openConversation(page);
    const network = await page.context().newCDPSession(page);
    await network.send("Network.enable");
    await network.send("Network.emulateNetworkConditions", { offline: false, latency: 300, downloadThroughput: -1, uploadThroughput: -1 });
    await page.getByRole("button", { name: "Add attachment" }).click();
    const contact = page.getByText("Contact", { exact: true });
    await expect(contact).toBeVisible();
    await page.waitForTimeout(pause);
    await contact.click();
    const picker = page.getByText("Send Contact", { exact: true }).locator("..");
    await expect(picker).toBeVisible();
    await picker.getByPlaceholder("Search contacts").fill("Nina");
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
