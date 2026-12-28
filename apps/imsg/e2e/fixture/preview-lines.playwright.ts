import type { Locator } from "@playwright/test";
import { expect, test } from "../fixtures/desk";

const ALEX = "iMessage;-;+16195550101";
const LONG_INBOUND = "Hey are you still coming to the showcase on Saturday? I need final set times and the guest list by tonight so I can send everything to the venue before they close for the weekend";

async function renderedLines(text: Locator): Promise<number> {
  return text.evaluate((node) => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)));
}

for (const [layout, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`${layout} rows preview a long message on two lines`, async ({ desk }) => {
    await desk.page.setViewportSize(viewport);
    await desk.receive(ALEX, LONG_INBOUND);
    await desk.page.goto("/", { waitUntil: "domcontentloaded" });
    const preview = desk.page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).first().getByText(LONG_INBOUND);
    await expect(preview).toBeVisible();
    // The row can remount right after first paint, and a detached node measures NaN; poll the mounted one.
    await expect.poll(() => renderedLines(preview)).toBe(2);
  });
}
