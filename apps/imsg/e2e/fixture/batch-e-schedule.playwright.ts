import { expect, test, openView } from "../fixtures/desk";

test("Send later menu opens above its toolbar control and the date editor above the send button", async ({ desk }) => {
  const page = desk.page;
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/?schedule", { waitUntil: "domcontentloaded" });
  await openView(page, "To review");
  await expect(page.getByRole("heading", { name: "To review" })).toBeVisible();
  await page.getByTestId("conversation-row").first().click();
  await page.getByPlaceholder("iMessage").fill("Doors at 8");
  const send = (await page.getByRole("button", { name: "Send", exact: true }).boundingBox())!;

  const later = page.getByRole("button", { name: "Send later" });
  const laterBox = (await later.boundingBox())!;
  await later.click();
  const menuItem = page.getByText("Choose Date & Time…", { exact: true });
  await expect(menuItem).toBeVisible();
  const menu = menuItem.locator("xpath=../..");
  const menuBox = (await menu.boundingBox())!;
  expect(Math.abs(menuBox.x - laterBox.x), "menu left edge on Send later").toBeLessThanOrEqual(16);
  expect(menuBox.y + menuBox.height, "menu above Send later").toBeLessThanOrEqual(laterBox.y);

  await menuItem.click();
  const title = page.getByText("Choose Date & Time", { exact: true });
  await expect(title).toBeVisible();
  const editor = page.getByRole("button", { name: "Save schedule" }).locator("xpath=../..");
  // The editor fades in; measure once it is there.
  await expect.poll(async () => {
    const box = (await editor.boundingBox())!;
    return Math.abs(box.x + box.width - (send.x + send.width));
  }, { message: "editor right edge on the send button" }).toBeLessThanOrEqual(2);
  const card = (await editor.boundingBox())!;
  expect(card.y + card.height, "editor above the send button").toBeLessThanOrEqual(send.y);
  expect(send.y - (card.y + card.height), "editor sits right on the send button").toBeLessThanOrEqual(16);
  await page.screenshot({ path: "/tmp/comma-ui-batch-e/after/schedule-anchored-desk.png", animations: "disabled" });
});

for (const [name, viewport] of [["desk", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test(`Save stands still from its first frame while the date editor fades in (${name})`, async ({ desk }) => {
    const page = desk.page;
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto("/?schedule", { waitUntil: "domcontentloaded" });
    if (name === "desk") await openView(page, "To review");
    await page.getByTestId("conversation-row").first().click();
    await page.getByPlaceholder("iMessage").fill("Doors at 8");
    await page.getByRole("button", { name: "Send later" }).click();
    // Every frame from the first one that has the button: where it stands, and how far the fade is.
    await page.evaluate(() => {
      const frames: { at: string; shown: number }[] = [];
      Object.assign(window, { saveFrames: frames });
      const look = () => {
        const save = document.querySelector('[aria-label="Save schedule"]');
        if (save) {
          const { x, y, width, height } = save.getBoundingClientRect();
          let shown = 1;
          for (let node: Element | null = save; node; node = node.parentElement) shown *= Number(getComputedStyle(node).opacity);
          frames.push({ at: [x, y, width, height].map((n) => n.toFixed(2)).join(" "), shown });
        }
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await page.getByText("Choose Date & Time…", { exact: true }).click();
    const frames = () => page.evaluate(() => (window as unknown as { saveFrames: { at: string; shown: number }[] }).saveFrames);
    await expect.poll(async () => (await frames()).at(-1)?.shown, { message: "the fade is over" }).toBe(1);
    const seen = await frames();
    expect(seen.some((frame) => frame.shown < 0.9), "the fade was watched").toBe(true);
    expect([...new Set(seen.map((frame) => frame.at))], "places Save stood at").toHaveLength(1);
  });
}
