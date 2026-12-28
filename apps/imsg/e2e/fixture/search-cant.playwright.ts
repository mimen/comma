import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/desk";

/** What a search says that nobody can answer: this page has no copy of the messages, and then no connection. */
const CANT = "Can't search right now";
const WORDS = "zanzibar";
const listSearch = (page: Page) => page.getByLabel("Search conversations and messages");
const palette = (page: Page) => page.getByRole("combobox", { name: "Search or jump to" });
const mailSearch = (page: Page) => page.getByRole("textbox", { name: "Search mail" });
const screenSearch = (page: Page) => page.getByPlaceholder("Search contacts and messages…");

/** Holds back every message search until `release` runs. */
async function holdSearches(page: Page): Promise<() => void> {
  const gate = Promise.withResolvers<void>();
  await page.route("**/__fixture/convex", async (route) => {
    if (route.request().postData()?.includes("comma/queries:searchMessages")) await gate.promise;
    await route.continue();
  });
  return gate.resolve;
}

/** A picture for whoever asks for one: IMSG_SHOTS names the folder. */
async function shot(page: Page, name: string): Promise<void> {
  if (process.env.IMSG_SHOTS) await page.screenshot({ path: `${process.env.IMSG_SHOTS}/${name}.png` });
}

test("the field above the list says nothing until it knows, and then what it found", async ({ page }) => {
  const release = await holdSearches(page);
  await page.goto("/");
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  await listSearch(page).fill(WORDS);
  await expect(page.getByTestId("conversation-row")).toHaveCount(0);
  await page.waitForTimeout(600);
  await expect(page.getByText("No conversations", { exact: true })).toHaveCount(0);
  await expect(page.getByText(CANT)).toHaveCount(0);
  await shot(page, "list-looking");
  release();
  await expect(page.getByText("No conversations", { exact: true })).toBeVisible();
  await shot(page, "list-none");
});

test("without a copy and without a connection no search claims that nothing was found", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  // Their code loads on the first use, so both have been open once.
  await page.keyboard.press("ControlOrMeta+k");
  await expect(palette(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette(page)).toHaveCount(0);
  await context.setOffline(true);

  await listSearch(page).fill(WORDS);
  await expect(page.getByText(CANT)).toBeVisible();
  await expect(page.getByText("No conversations", { exact: true })).toHaveCount(0);
  await shot(page, "list-cant");
  await listSearch(page).fill("");
  await expect(listSearch(page)).toHaveValue("");
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  await expect(page.getByText(CANT)).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+k");
  await palette(page).fill(WORDS);
  await expect(page.getByRole("listbox", { name: "Results" }).getByText(CANT)).toBeVisible();
  await expect(page.getByText(/No results/)).toHaveCount(0);
  await shot(page, "palette-cant");
});

for (const [size, viewport] of Object.entries({ phone: { width: 390, height: 844 }, laptop: { width: 1440, height: 900 } })) {
  test(`the search screen says that it can't search, and searches once it can (${size})`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    await page.goto("/search");
    await expect(screenSearch(page)).toBeVisible();
    await context.setOffline(true);
    await screenSearch(page).fill(WORDS);
    await expect(page.getByText(CANT)).toBeVisible();
    await expect(page.getByText(/No results/)).toHaveCount(0);
    await shot(page, `search-cant-${size}`);
    await context.setOffline(false);
    await screenSearch(page).fill(`${WORDS}s`);
    await expect(page.getByText(/No results/)).toBeVisible();
    await shot(page, `search-none-${size}`);
  });

  test(`Mail's field says nothing until it knows, and that it can't search when nobody can (${size})`, async ({ page, context }) => {
    await page.setViewportSize(viewport);
    const release = await holdSearches(page);
    await page.goto("/mail");
    const list = page.getByTestId("mail-list");
    await expect(list.getByTestId("mail-row").first()).toBeVisible();
    await mailSearch(page).fill(WORDS);
    await expect(list.getByTestId("mail-row")).toHaveCount(0);
    await page.waitForTimeout(600);
    await expect(list.getByText("No matches.")).toHaveCount(0);
    await expect(list.getByText(CANT)).toHaveCount(0);
    await shot(page, `mail-looking-${size}`);
    release();
    await expect(list.getByText("No matches.")).toBeVisible();
    await shot(page, `mail-none-${size}`);

    await context.setOffline(true);
    await mailSearch(page).fill(`${WORDS}s`);
    await expect(list.getByText(CANT)).toBeVisible();
    await expect(list.getByText("No matches.")).toHaveCount(0);
    await shot(page, `mail-cant-${size}`);
    // What is loaded is still found by its sender or subject.
    await mailSearch(page).fill("Sam");
    await expect(list.getByTestId("mail-row").first()).toBeVisible();
    await expect(list.getByText(CANT)).toHaveCount(0);
    await context.setOffline(false);
    await mailSearch(page).fill(WORDS);
    await expect(list.getByText("No matches.")).toBeVisible();
  });
}
