import { expect, openView, test } from "../fixtures/desk";

type Mortal = Window & { endChannels: () => void };

test("messages keep showing without a click, and typing and sending go on, after the browser's message channels died", async ({ desk }) => {
  const { page } = desk;
  // As WebKit does it when its network process ends and another takes its place: a channel made before never delivers again, one made afterwards works.
  await page.addInitScript(() => {
    let ends = 0;
    window.MessageChannel = class extends MessageChannel {
      constructor() {
        super();
        const born = ends;
        for (const port of [this.port1, this.port2]) {
          const post = port.postMessage.bind(port);
          port.postMessage = (message: unknown) => { if (born === ends) post(message); };
        }
      }
    };
    (window as unknown as Mortal).endChannels = () => { ends++; };
  });
  const end = () => page.evaluate(() => (window as unknown as Mortal).endChannels());

  await page.goto("/", { waitUntil: "domcontentloaded" });
  // Today moves a conversation to another group once it is answered.
  await openView(page, "All");
  const alex = page.getByTestId("conversation-row").filter({ hasText: "Alex Rivera" });
  await alex.click();
  const thread = page.getByTestId("thread-view");
  await expect(thread.getByText("Can you send the final arrival time?", { exact: true })).toBeVisible();

  const arrives = async (text: string) => {
    await end();
    const answered = page.waitForResponse(async (response) => response.url().endsWith("/__fixture/convex") && (await response.text()).includes(text));
    await desk.receive(desk.chats.needs, text, "+16195550101");
    await answered;
    await Promise.all([
      expect(thread.getByText(text, { exact: true })).toBeVisible({ timeout: 1_000 }),
      expect(alex).toContainText(text, { timeout: 1_000 }),
    ]);
  };
  await arrives("Are you there?");
  await arrives("Still there?");

  await end();
  const composer = page.getByPlaceholder("iMessage");
  await composer.pressSequentially("Yes, at nine");
  await expect(composer).toHaveValue("Yes, at nine");
  await composer.press("Enter");
  await expect(thread.getByText("Yes, at nine", { exact: true })).toBeVisible();
  await expect(alex).toContainText("Yes, at nine");
  await arrives("See you at nine");
});
