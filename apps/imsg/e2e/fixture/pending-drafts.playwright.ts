import { fileURLToPath } from "node:url";
import { expect, openView, test } from "../fixtures/desk";
import { FIXTURE_NOW } from "./world";

const LIST_SCREENSHOT = fileURLToPath(new URL("../../artifacts/pending-drafts-list.png", import.meta.url));
const OPEN_SCREENSHOT = fileURLToPath(new URL("../../artifacts/pending-draft-open.png", import.meta.url));

test("a new-thread draft lists in Drafts, opens with recipient details, persists edits, and discards cleanly", async ({ desk }) => {
  const { page, request } = desk;
  await page.addInitScript((fixtureNow) => {
    const realNow = Date.now.bind(Date);
    const offset = fixtureNow - realNow();
    Date.now = () => realNow() + offset;
  }, FIXTURE_NOW);

  const convex = async (name: string, args: Record<string, unknown>) => {
    const response = await request.post("/__fixture/convex", { data: { name, args } });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };

  await convex("comma/drafts:preparePendingDraft", {
    address: "+18055550199",
    displayName: "DJ Nozu",
    formattedAddress: "(805) 555-0199",
    text: "Hey DJ Nozu, would you be free to play a set on May 10?",
    note: "UW-42: Initial outreach for May 10 slot",
  });

  const sent: Array<{ kind: string; addresses?: string[]; text?: string; service?: string }> = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname !== "/__fixture/convex") return;
    const body = req.postDataJSON() as { name: string; args: { payload?: typeof sent[number] } };
    if (body.name === "comma/outbox:enqueue" && body.args.payload) sent.push(body.args.payload);
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openView(page, "Drafts");

  const row = page.getByTestId("pending-draft-row");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("DJ Nozu");
  await expect(row).toContainText("New thread");
  await expect(row).toContainText("(805) 555-0199");
  await expect(row).toContainText("Hey DJ Nozu, would you be free to play a set on May 10?");
  await page.waitForTimeout(1000);
  await page.screenshot({ path: LIST_SCREENSHOT, animations: "disabled" });

  await row.click();
  const sheet = page.getByRole("dialog", { name: "New message" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("pending-draft-recipient")).toContainText("DJ Nozu");
  await expect(sheet.getByTestId("pending-draft-recipient")).toContainText("(805) 555-0199");
  await expect(sheet.getByTestId("pending-draft-recipient")).toContainText("Starts a new thread");
  await expect(sheet).toContainText("UW-42: Initial outreach for May 10 slot");
  const message = sheet.getByLabel("Message", { exact: true });
  await expect(message).toHaveValue("Hey DJ Nozu, would you be free to play a set on May 10?");
  await page.waitForTimeout(500);
  await page.screenshot({ path: OPEN_SCREENSHOT, animations: "disabled" });

  // Edit and verify persistence across close + reopen (closing flushes any pending debounced save).
  await message.fill("Hey DJ Nozu, are you around May 10 for a late set?");
  await sheet.getByRole("button", { name: "Close New message" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(row).toContainText("Hey DJ Nozu, are you around May 10 for a late set?");

  await row.click();
  await expect(sheet.getByLabel("Message", { exact: true })).toHaveValue("Hey DJ Nozu, are you around May 10 for a late set?");

  // Discarding removes the pending draft and never enqueues a createChat.
  await sheet.getByRole("button", { name: "Discard draft", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("pending-draft-row")).toHaveCount(0);
  expect(sent).toEqual([]);
});

test("sending a new-thread draft from Comma uses createChat with auto service and clears the draft", async ({ desk }) => {
  const { page, request } = desk;
  const response = await request.post("/__fixture/convex", {
    data: {
      name: "comma/drafts:preparePendingDraft",
      args: {
        address: "+18055550199",
        displayName: "DJ Nozu",
        formattedAddress: "(805) 555-0199",
        text: "First message to start thread",
      },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);

  const sent: Array<{ kind: string; addresses?: string[]; text?: string; service?: string }> = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname !== "/__fixture/convex") return;
    const body = req.postDataJSON() as { name: string; args: { payload?: typeof sent[number] } };
    if (body.name === "comma/outbox:enqueue" && body.args.payload) sent.push(body.args.payload);
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openView(page, "Drafts");
  await page.getByTestId("pending-draft-row").click();
  const sheet = page.getByRole("dialog", { name: "New message" });
  await expect(sheet.getByLabel("Message", { exact: true })).toHaveValue("First message to start thread");
  await sheet.getByRole("button", { name: "Send", exact: true }).click();

  await expect.poll(() => sent.filter((p) => p.kind === "createChat")).toEqual([
    expect.objectContaining({
      kind: "createChat",
      addresses: ["+18055550199"],
      text: "First message to start thread",
      service: "auto",
    }),
  ]);
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId("pending-draft-row")).toHaveCount(0);
});

test("an uncertain new-thread send keeps the draft, disables Send, and unblocks when the user clicks It was not sent", async ({ desk }) => {
  const { page, request } = desk;
  const response = await request.post("/__fixture/convex", {
    data: {
      name: "comma/drafts:preparePendingDraft",
      args: {
        address: "+18055550199",
        displayName: "DJ Nozu",
        formattedAddress: "(805) 555-0199",
        text: "Still need to send this if it did not go through",
        unknownSend: { clientKey: "cmd-unk-1", at: FIXTURE_NOW - 60_000, error: "bridge dropped" },
      },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openView(page, "Drafts");
  await page.getByTestId("pending-draft-row").click();

  const sheet = page.getByRole("dialog", { name: "New message" });
  await expect(sheet.getByTestId("unknown-create-chat-banner")).toBeVisible();
  await expect(sheet.getByLabel("Message", { exact: true })).toHaveValue("Still need to send this if it did not go through");
  await expect(sheet.getByRole("button", { name: "Send", exact: true })).toBeDisabled();

  await sheet.getByRole("button", { name: "It was not sent", exact: true }).click();
  await expect(sheet.getByTestId("unknown-create-chat-banner")).toHaveCount(0);
  await expect(sheet.getByLabel("Message", { exact: true })).toHaveValue("Still need to send this if it did not go through");
  await expect(sheet.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
});
