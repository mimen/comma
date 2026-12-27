import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/desk";
import { fixtureConversationId } from "../../shared/fixture-ids";

// A phone widens the page to its widest element, and with it every sheet laid over the page.
test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

const box = async (locator: Locator) => {
  const found = await locator.boundingBox();
  if (!found) throw new Error("not on screen");
  return found;
};
const pageWidth = (page: Page) => page.evaluate(() => ({ page: document.documentElement.scrollWidth, window: window.innerWidth }));

for (const chat of ["needs", "waiting", "unreadGroup"] as const) {
  test(`a conversation is as wide as the phone, ${chat}`, async ({ desk: { chats, page } }) => {
    await page.goto(`/c/${fixtureConversationId(chats[chat])}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("thread-message-list")).toBeVisible();
    await expect(page.getByTestId("state-strip")).toBeVisible();
    expect(await pageWidth(page)).toEqual({ page: 390, window: 390 });
    // The strip above the message field still lines up with the row under it.
    const strip = await box(page.getByTestId("state-strip"));
    expect({ left: strip.x, right: 390 - strip.x - strip.width }).toEqual({ left: 18, right: 18 });
  });
}

for (const button of ["Add attachment", "More actions"]) {
  test(`${button} opens a sheet in the middle of the phone`, async ({ desk: { chats, page } }) => {
    await page.goto(`/c/${fixtureConversationId(chats.needs)}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("state-strip")).toBeVisible();
    await page.getByRole("button", { name: button }).tap();
    const cancel = page.getByText("Cancel", { exact: true }).locator("..");
    await expect(cancel).toBeVisible();
    await page.waitForTimeout(400);
    const sheet = await box(cancel);
    expect({ left: sheet.x, right: 390 - sheet.x - sheet.width }).toEqual({ left: 8, right: 8 });
  });
}
