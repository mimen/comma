import type { Page } from "@playwright/test";
import { expect, openView, test } from "../fixtures/desk";

async function swipe(page: Page, rowName: string, dx: number) {
  const row = page.getByTestId("conversation-row").filter({ hasText: rowName });
  const box = (await row.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const y = box.y + box.height / 2;
  const x0 = box.x + box.width / 2;
  const touch = (type: string, x: number) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  await touch("touchStart", x0);
  for (let step = 1; step <= 16; step++) {
    await touch("touchMove", x0 + (dx * step) / 16);
    await page.waitForTimeout(16);
  }
  await touch("touchEnd", x0 + dx);
}

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

test("a phone row swiped right marks the conversation unread, with gesture-handler outside the entry chunk", async ({ desk }) => {
  const page = desk.page;
  const scripts: string[] = [];
  page.on("request", (request) => { if (request.url().endsWith(".js")) scripts.push(request.url()); });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("conversation-row").first()).toBeVisible();
  await openView(page, "All");

  const entry = scripts.find((url) => /\/entry-[0-9a-f]+\.js$/.test(url));
  const entrySource = await (await page.request.get(entry!)).text();
  expect(entrySource.includes("GestureDetector got more than one view as a child"), "gesture-handler is in the entry chunk").toBe(false);

  // Jordan Lee starts read in the fixture world, so the swipe's effect is the unread label appearing.
  const jordan = page.locator('[data-testid="conversation-row"][aria-label^="Jordan Lee, "]');
  await expect(jordan).toHaveCount(1);
  await expect(page.locator('[data-testid="conversation-row"][aria-label^="Jordan Lee, unread,"]')).toHaveCount(0);
  await expect.poll(() => scripts.some((url) => /\/row-pan-[0-9a-f]+\.js$/.test(url))).toBe(true);
  await swipe(page, "Jordan Lee", 200);
  await expect(page.locator('[data-testid="conversation-row"][aria-label^="Jordan Lee, unread,"]')).toHaveCount(1);
});

test("a phone row swiped away to settle folds where it was let go, and never jumps back to its place first", async ({ desk }) => {
  const page = desk.page;
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openView(page, "Unanswered");
  const row = page.getByTestId("conversation-row").filter({ hasText: "Launch Crew" });
  await expect(row).toBeVisible();
  // Every frame, how far left of its place the row sits.
  await page.evaluate(() => {
    const slid: number[] = [];
    (window as unknown as { __slid: number[] }).__slid = slid;
    const find = () => [...document.querySelectorAll('[data-testid="conversation-row"]')].find((el) => el.getAttribute("aria-label")?.startsWith("Launch Crew"));
    const rest = find()!.getBoundingClientRect().left;
    const tick = () => {
      const el = find();
      if (el) slid.push(Math.round(rest - el.getBoundingClientRect().left));
      requestAnimationFrame(tick);
    };
    tick();
  });
  // The row takes a swipe once the gesture code has loaded and mounted; only the swipe it took counts.
  await expect(async () => {
    await page.evaluate(() => { (window as unknown as { __slid: number[] }).__slid.length = 0; });
    await swipe(page, "Launch Crew", -200);
    await expect(row).toHaveCount(0, { timeout: 3_000 });
  }).toPass();
  const slid = await page.evaluate(() => (window as unknown as { __slid: number[] }).__slid);
  const furthest = Math.max(...slid);
  expect(furthest).toBeGreaterThan(100);
  expect(Math.min(...slid.slice(slid.indexOf(furthest)))).toBeGreaterThan(furthest - 40);
});
