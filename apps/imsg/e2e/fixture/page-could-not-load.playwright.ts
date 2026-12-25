import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/desk";

const CODE = "**/contacts-workspace-*.js";
const SIZES = [{ name: "laptop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;

/** Presses Contacts from the list. Its code loads then, not with the page. */
async function openContacts(page: Page, size: (typeof SIZES)[number]): Promise<void> {
  await page.setViewportSize(size);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  if (size.name === "phone") await page.getByTestId("phone-tab-bar").getByRole("tab", { name: "Contacts" }).click();
  else await page.getByRole("button", { name: "Contacts", exact: true }).click();
}

for (const size of SIZES) {
  test(`Contacts says when its code can't be reached, and Try again loads it, ${size.name}`, async ({ desk: { page } }) => {
    await page.route(CODE, (route) => route.abort("internetdisconnected"));
    await openContacts(page, size);
    await expect(page.getByText("Couldn't load this page")).toBeVisible();
    await page.screenshot({ path: `/tmp/comma-page-not-reached-${size.name}.png`, animations: "disabled" });
    await page.unroute(CODE);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByText("Night Shift Collective").filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText("Couldn't load this page")).toHaveCount(0);
  });

  test(`Contacts whose code a release took away offers Reload, which opens it, ${size.name}`, async ({ desk: { page } }) => {
    // What the server answers for a file it no longer has.
    await page.route(CODE, (route) => route.fulfill({ contentType: "text/html", body: "<!DOCTYPE html><title>Comma</title>" }));
    await openContacts(page, size);
    await expect(page.getByText("Couldn't load this page")).toBeVisible();
    await page.screenshot({ path: `/tmp/comma-page-taken-away-${size.name}.png`, animations: "disabled" });
    await page.unroute(CODE);
    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.getByText("Night Shift Collective").filter({ visible: true }).first()).toBeVisible();
    await expect(page).toHaveURL(/\/contacts$/);
  });
}
