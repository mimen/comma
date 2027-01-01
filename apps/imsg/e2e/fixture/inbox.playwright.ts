import type { Page } from "@playwright/test";
import { expect, openView, settledCount, test } from "../fixtures/desk";
import { FIXTURE_NOW } from "./world";

const WIDE = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

const rows = (page: Page) => page.getByTestId("conversation-row");
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const names = (page: Page) => rows(page).evaluateAll((all) => all.map((one) => (one.getAttribute("aria-label") ?? "").split(",")[0]));

async function openInbox(page: Page, size: { width: number; height: number }): Promise<void> {
  // The fixture's server lives at FIXTURE_NOW; on the real clock every pass would be months old.
  await page.addInitScript((fixtureNow) => {
    const offset = fixtureNow - Date.now();
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + offset;
  }, FIXTURE_NOW);
  await page.setViewportSize(size);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await settledCount(rows(page));
}

test("inbox: pinned first, then newest; a new message moves its conversation up to just under the pins", async ({ desk }) => {
  const { page } = desk;
  await openInbox(page, WIDE);
  const before = await names(page);
  expect(before[0], "Alex is pinned, though Launch Crew wrote later").toBe("Alex Rivera");

  const last = before.at(-1)!;
  await desk.receive("iMessage;-;+16195550211", "One more thing about Saturday", "+16195550211");
  await expect.poll(async () => (await names(page)).slice(0, 2)).toEqual(["Alex Rivera", last]);
  expect((await names(page)).toSorted()).toEqual(before.toSorted());
});

test("inbox: a new message never moves the list under somebody who has scrolled down", async ({ desk }) => {
  const { page } = desk;
  await openInbox(page, { width: 1280, height: 560 });
  const list = page.getByTestId("conversation-list-scroll");
  await list.hover();
  await page.mouse.wheel(0, 300);
  const marked = row(page, "Marcus Reed");
  await expect(marked).toBeInViewport();
  const before = (await marked.boundingBox())!.y;
  await desk.receive("iMessage;-;+16195550211", "One more thing about Saturday", "+16195550211");
  await expect.poll(async () => (await names(page))[1]).not.toBe("Launch Crew");
  expect(Math.abs((await marked.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
});

for (const [device, size] of [["desktop", WIDE], ["phone", PHONE]] as const) {
  test(`catch up on ${device}: five conversations, each handled one way, to Done and the next five`, async ({ desk }) => {
    const { page } = desk;
    await openInbox(page, size);
    const wide = device === "desktop";
    const everyone = await names(page);
    await page.getByRole("button", { name: "Catch up", exact: true }).click();
    const header = (text: string) => page.getByRole("heading", { name: text, exact: true });
    await expect(header("Catch up, 1 of 5")).toBeVisible();
    await expect(rows(page)).toHaveCount(5);
    const five = await names(page);
    expect(five.every((name) => everyone.includes(name)), "only people from the inbox").toBe(true);
    expect(five, "groups are left out").not.toContain("Launch Crew");

    // The desktop opens the first by itself; a phone shows the five and waits for a tap.
    if (!wide) await rows(page).first().click();
    const thread = page.getByTestId(wide ? "thread-view" : "state-strip").last();
    await expect(thread).toBeVisible();
    const on = (index: number) => wide
      ? expect(rows(page).nth(index)).toHaveAttribute("aria-selected", "true")
      : expect(page.getByText(five[index]!, { exact: true }).last()).toBeVisible();
    await on(0);

    // Pass by its button.
    await page.getByTestId("thread-pass").last().click();
    await on(1);
    // Settle.
    await page.getByTestId("thread-settle").last().click();
    await on(2);
    // Reply.
    const composer = page.getByPlaceholder(/iMessage|Text Message/).last();
    await composer.fill("On it");
    await composer.press("Enter");
    if (!wide) await page.getByRole("button", { name: "Send", exact: true }).last().click({ timeout: 2_000 }).catch(() => undefined);
    await on(3);
    if (wide) {
      await expect(header("Catch up, 4 of 5")).toBeVisible();
      // Snooze by key, outside the composer, then pass by key from inside it.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press("Shift+H");
      await on(4);
      await page.getByPlaceholder(/iMessage|Text Message/).click();
      await page.keyboard.press("Meta+Shift+P");
    } else {
      await page.getByTestId("thread-pass").last().click();
      await on(4);
      await page.getByTestId("thread-pass").last().click();
    }

    const done = page.getByTestId("catch-up-done");
    await expect(done.getByRole("heading", { name: "Done" })).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await done.getByRole("button", { name: "Next five" }).click();
    await expect(header("Catch up, 1 of 5")).toBeVisible();
    const next = await names(page);
    expect(next, "the one passed on first does not lead the next five").not.toContain(five[0]);
    if (!wide) await expect(rows(page)).toHaveCount(5);

    await page.getByRole("button", { name: "Back to inbox" }).click();
    await expect(page.getByRole("button", { name: "Catch up", exact: true })).toBeVisible();
    await expect(row(page, five[0]!), "a pass leaves it unanswered").toHaveCount(1);
    await expect(row(page, five[1]!), "a settle does not").toHaveCount(0);
  });
}

for (const [device, size] of [["desktop", WIDE], ["phone", PHONE]] as const) {
  test(`select on ${device}: several settle together, a newer message unticks its row, and one Undo brings them all back`, async ({ desk }) => {
    const { page } = desk;
    await openInbox(page, size);
    const before = await names(page);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await expect(page.getByRole("button", { name: "Settle 0" })).toBeDisabled();
    for (const name of ["Avery Brooks", "Nina Park", "Mina Patel"]) await row(page, name).click();
    await expect(row(page, "Nina Park")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("thread-view"), "ticking opens nothing").toHaveCount(0);

    // Mina writes again before the press, so what was ticked is no longer her last message.
    await desk.receive("iMessage;-;+16195550211", "One more thing about Saturday", "+16195550211");
    await expect(page.getByRole("button", { name: "Settle 2" })).toBeVisible();
    await expect(row(page, "Mina Patel")).toHaveAttribute("aria-checked", "false");
    await page.getByRole("button", { name: "Settle 2" }).click();

    await expect(page.getByText("Settled 2 conversations", { exact: true })).toBeVisible();
    await expect(row(page, "Avery Brooks")).toHaveCount(0);
    await expect(row(page, "Nina Park")).toHaveCount(0);
    await expect(row(page, "Mina Patel")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Select", exact: true }), "it leaves selecting").toBeVisible();
    await page.getByRole("button", { name: /^Undo/ }).click();
    await expect(row(page, "Avery Brooks")).toHaveCount(1);
    await expect(row(page, "Nina Park")).toHaveCount(1);
    expect((await names(page)).toSorted()).toEqual(before.toSorted());
  });
}

test("select: All offers no box where there is nothing to settle, and Cancel or Escape leaves without settling", async ({ desk }) => {
  const { page } = desk;
  await openInbox(page, WIDE);
  await openView(page, "All");
  await row(page, "Avery Brooks").hover();
  await row(page, "Avery Brooks").getByRole("button", { name: "Settle Avery Brooks" }).click();
  await expect(row(page, "Avery Brooks").getByTestId("row-unanswered")).toHaveCount(0);
  await expect(row(page, "Nina Park").getByTestId("row-unanswered")).toHaveCount(1);

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await expect(row(page, "Avery Brooks")).toBeDisabled();
  await row(page, "Nina Park").click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await expect(page.getByRole("button", { name: "Settle 0" }), "Cancel forgets what was ticked").toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Select", exact: true })).toBeVisible();
  await openView(page, "Waiting");
  await expect(page.getByRole("button", { name: "Select", exact: true })).toHaveCount(0);
});

test("settle hints: a day-old closing reply gets one, a warm message and a fresh one never do, and Keep ends them there", async ({ desk }) => {
  const { page, request } = desk;
  const HOUR = 3_600_000;
  const wrote = async (number: string, text: string, ago: number) => {
    const sent = await request.post("/__fixture/receive", { data: { chatGuid: `iMessage;-;${number}`, text, handle: number, dateCreated: FIXTURE_NOW - ago } });
    expect(sent.ok()).toBe(true);
  };
  await wrote("+16195550211", "Sounds good", 25 * HOUR);
  await wrote("+16195550210", "Love you, get home safe", 24.3 * HOUR);
  await wrote("+16195550201", "Got it", HOUR);
  await openInbox(page, WIDE);
  const hints = page.getByTestId("row-settle-hint");
  await expect(hints).toHaveCount(1);
  await expect(row(page, "Love you, get home safe").getByTestId("row-settle-hint")).toHaveCount(0);
  await expect(row(page, "Got it").getByTestId("row-settle-hint")).toHaveCount(0);
  const order = await names(page);

  // The row's hint settles on that message, with the usual Undo, and opens nothing.
  await row(page, "Mina Patel").hover();
  await expect(row(page, "Mina Patel").getByRole("button", { name: /^Settle/ }), "hovering adds no second Settle").toHaveCount(1);
  await row(page, "Mina Patel").getByTestId("row-settle-hint").click();
  await expect(page.getByText("Settled Mina Patel", { exact: true })).toBeVisible();
  await expect(row(page, "Mina Patel")).toHaveCount(0);
  await expect(page.getByTestId("thread-view")).toHaveCount(0);
  await page.getByRole("button", { name: /^Undo/ }).click();
  await expect.poll(() => names(page), "a hint never moves its row").toEqual(order);

  await row(page, "Mina Patel").click();
  const strip = page.getByTestId("state-strip");
  await expect(strip.getByTestId("strip-lead")).toContainText("Looks finished");
  await expect(strip.getByTestId("thread-settle")).toBeVisible();
  await strip.getByTestId("thread-keep").click();
  await expect(strip.getByTestId("strip-lead")).toContainText("Your turn");
  await expect(hints).toHaveCount(0);
});
