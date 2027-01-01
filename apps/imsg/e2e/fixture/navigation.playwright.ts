import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/desk";

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });

async function helpChord(page: Page, view: string): Promise<string | null> {
  await page.keyboard.press("Meta+/");
  const row = page.getByText(`Go to ${view}`, { exact: true }).locator("..");
  const chord = await row.innerText();
  await page.keyboard.press("Escape");
  return chord.replace(`Go to ${view}`, "").trim();
}

const trigger = (page: Page) => page.getByRole("button", { name: /^More views/ });
const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(`^${name}(, \\d+)?$`) });

test("navigation: it opens on Unanswered, with All beside it and every other view under More", async ({ desk }) => {
  const page = desk.page;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(tab(page, "Unanswered")).toHaveAttribute("aria-selected", "true");
    await expect(heading(page, "Unanswered")).toBeAttached();
    await expect(trigger(page)).toHaveText(/^More/);
    // Jordan's last message is the user's own, so only All lists him.
    await expect(page.getByTestId("conversation-row").first()).toBeVisible();
    await expect(page.getByTestId("conversation-row").filter({ hasText: "Jordan Lee" })).toHaveCount(0);

    await tab(page, "All").click();
    await expect(tab(page, "All")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("conversation-row").filter({ hasText: "Jordan Lee" })).toHaveCount(1);
    await expect(page.getByText(/^(Today|This week|Older)$/)).toHaveCount(0);

    await trigger(page).click();
    await expect(page.getByRole("option")).toHaveText(
      ["Waiting", "Unread", "Snoozed", "Drafts", "To talk to", "Agents", "Settled"].map((label) => new RegExp(label)),
    );
    await page.getByRole("option", { name: /Waiting/ }).click();
    await expect(heading(page, "Waiting")).toBeAttached();
    await expect(trigger(page), "More says which view is open").toHaveText(/^Waiting/);
  }
});

test("navigation: ⌘N follows the views' order, and help says the same", async ({ desk }) => {
  const page = desk.page;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  await page.keyboard.press("Meta+5");
  await expect(heading(page, "Snoozed")).toBeAttached();
  await expect(page.getByText(/^Nothing snoozed/)).toBeVisible();
  expect(await helpChord(page, "Snoozed")).toBe("⌘5");
  await page.keyboard.press("Meta+2");
  await expect(heading(page, "All messages")).toBeAttached();
  await page.keyboard.press("Meta+1");
  await expect(heading(page, "Unanswered")).toBeAttached();
});

test("navigation: an empty view carries no count", async ({ desk }) => {
  const page = desk.page;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await trigger(page).click();
  // Each option's text starts with its icon glyph, so the labels are anchored at the end only.
  await expect(page.getByRole("option").filter({ hasText: "Waiting" })).toHaveText(/Waiting3$/);
  await expect(page.getByRole("option").filter({ hasText: "Snoozed" })).toHaveText(/Snoozed$/);
});

test("navigation: the shortcut list fits the window and scrolls to its last shortcut", async ({ desk }) => {
  const page = desk.page;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  await page.keyboard.press("Meta+/");
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(dialog.getByText("Back to list", { exact: true })).toBeInViewport();
  const card = (await dialog.boundingBox())!;
  expect(card.y + card.height, "the card ends inside the window").toBeLessThanOrEqual(900);

  const last = dialog.getByTestId("keyboard-help-list").locator("> div > div").last();
  await expect(last).not.toBeInViewport();
  await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
  await page.mouse.wheel(0, 4000);
  await expect(last).toBeInViewport({ ratio: 1 });
});

test("navigation: an unknown path lands on the inbox at every width instead of a blank window", async ({ desk }) => {
  const page = desk.page;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/no-such-page");
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).first()).toBeVisible();
  }
});

test("navigation: a phone counts a group's people as the desktop does, on the person page and above the thread", async ({ desk }) => {
  const page = desk.page;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/person?address=%2B16195550104&name=Maya+Patel");
  const group = page.getByRole("button", { name: /^Launch Crew, / });
  await expect(group).toHaveAccessibleName(/^Launch Crew, Your turn (\d+[mhd]|[A-Z][a-z]{2} \d+), 3 people$/);
  await group.click();
  await expect(page.getByTestId("thread-view")).toBeVisible();
  await expect(page.getByText("3 people", { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.getByTestId("thread-view").getByText("3 people", { exact: true })).toBeVisible();
});
