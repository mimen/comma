import { fixtureConversationId } from "../../shared/fixture-ids";
import { expect, test } from "../fixtures/desk";
import { FIXTURE_NOW } from "./world";

test("staged files upload through Convex with the caption on the first attachment", async ({ desk }) => {
  const page = desk.page;
  const miniRequests: string[] = [];
  const commands: Array<{ kind: string; filename?: string; caption?: string; isAudioMessage?: boolean }> = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/events" || (path.startsWith("/api/") && !["/api/deploy/status", "/api/convex-token"].includes(path))) miniRequests.push(path);
    if (path === "/__fixture/convex") {
      const body = request.postDataJSON() as { name: string; args: { payload?: typeof commands[number] } };
      if (body.name === "comma/outbox:enqueue" && body.args.payload?.kind === "sendAttachment") commands.push(body.args.payload);
    }
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).click();
  const thread = page.getByTestId("thread-view");
  await expect(thread).toBeVisible();
  await page.getByPlaceholder("iMessage").fill("Here are the notes");
  // Exercise the browser's file-drop entry point, then the actual Send button.
  await thread.evaluate((node) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["first"], "first.txt", { type: "text/plain" }));
    transfer.items.add(new File(["second"], "second.txt", { type: "text/plain" }));
    node.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.getByRole("button", { name: "Remove attachment" })).toHaveCount(2);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(thread.getByText("first.txt", { exact: true })).toBeVisible();
  await expect(thread.getByText("second.txt", { exact: true })).toBeVisible();
  // Each file's bubble draws on the tap, before its upload queues, so wait for both commands.
  await expect.poll(() => commands.length).toBe(2);
  expect(commands).toEqual([
    expect.objectContaining({ filename: "first.txt", caption: "Here are the notes", isAudioMessage: false }),
    expect.objectContaining({ filename: "second.txt", isAudioMessage: false }),
  ]);
  expect(commands[1]).not.toHaveProperty("caption");
  expect(miniRequests).toEqual([]);
  await page.screenshot({ path: "/tmp/convex-composer-upload.png", animations: "disabled" });
});

test("an unknown attachment outcome shows a component toast and does not retry", async ({ desk }) => {
  const page = desk.page;
  let sends = 0;
  await page.route("**/__fixture/convex", async (route) => {
    const body = route.request().postDataJSON() as { name: string; args: { payload?: { kind: string } } };
    if (body.name === "comma/outbox:enqueue" && body.args.payload?.kind === "sendAttachment") sends++;
    if (body.name !== "comma/outbox:getCommand") return route.continue();
    const response = await route.fetch();
    const receipt = await response.json();
    if (receipt?.result?.kind === "sendAttachment") {
      receipt.status = "unknown";
      receipt.error = "The bridge lost its confirmation";
    }
    await route.fulfill({ response, json: receipt });
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" }).click();
  await page.getByTestId("thread-view").evaluate((node) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["maybe sent"], "unknown.txt", { type: "text/plain" }));
    node.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Not sure this went through. Check the conversation before trying again.", { exact: true })).toBeVisible();
  await expect(page.getByText("Couldn't send the attachment. Check the bridge connection.", { exact: true })).toHaveCount(0);
  expect(sends).toBe(1);
});

// The newest messages take the place of the hit's page in one draw, and the ones on both pages stay on screen.
test("a file sent from a recent search hit shows before the server has it, and leaves no message on top of another", async ({ desk }) => {
  const page = desk.page;
  const chat = desk.chats.needs;
  for (let i = 1; i <= 12; i++) {
    await desk.receive(chat, i % 3 === 0 ? `Long ${i}. ${"Made-up words that wrap over several lines. ".repeat(8)}` : `Short ${i}`, "+16195550101");
  }
  await page.goto(`/c/${fixtureConversationId(chat)}?targetGuid=needs-2&targetDate=${FIXTURE_NOW - 18 * 60_000}`, { waitUntil: "domcontentloaded" });
  const thread = page.getByTestId("thread-view");
  const list = page.getByTestId("thread-message-list");
  await expect(thread.getByText("Can you send the final arrival time?", { exact: true })).toBeInViewport();
  await expect(list.getByText(/^Long 12\./)).toBeAttached();
  await thread.evaluate((node) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["made up"], "from-the-hit.txt", { type: "text/plain" }));
    node.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.getByRole("button", { name: "Remove attachment" })).toHaveCount(1);

  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/__fixture/convex", async (route) => {
    const body = route.request().postDataJSON() as { name: string };
    if (body.name.startsWith("comma/outbox:")) await held;
    await route.continue();
  });
  await list.evaluate((node) => {
    const seen = { frames: 0, covered: 0, fewest: Infinity };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    const look = (): void => {
      const rows = [...node.querySelectorAll("[data-mac-row-key]")].map((row) => row.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      seen.frames++;
      seen.fewest = Math.min(seen.fewest, rows.length);
      for (let i = 1; i < rows.length; i++) seen.covered = Math.max(seen.covered, Math.round(rows[i - 1]!.bottom - rows[i]!.top));
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const file = list.getByText("from-the-hit.txt", { exact: true });
  await expect(file, "while the server still holds the send").toBeInViewport();
  release();
  await expect(list.getByText("Sent", { exact: true })).toBeInViewport();
  await expect(file).toHaveCount(1);
  const seen = await page.evaluate(() => (window as unknown as { __seen: { frames: number; covered: number; fewest: number } }).__seen);
  expect(seen.frames).toBeGreaterThan(5);
  expect(seen.fewest, "messages drawn, in the emptiest frame").toBeGreaterThan(5);
  expect(seen.covered, "pixels of a message under the next one, in the worst frame").toBe(0);
});
