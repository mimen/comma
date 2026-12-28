import { describe, expect, test } from "bun:test";
import type { FunctionArgs, FunctionReference } from "convex/server";
import type { ConvexMessage } from "./convex-adapters";
import { applyMessagesOverlays, getCopyOverlays } from "./copy-overlays";
import { pendingGuid } from "@shared/pending-send";
import { mailSendActionsVia, type MailSendClient } from "./mail-send-optimistic";

interface FakePage {
  page: { guid: string; text: string; sendState?: "queued" | "sending" | "failed" | "notSent" }[];
  isDone: boolean;
  continueCursor: string;
}

function makeHarness(initial: FakePage) {
  let committed = initial.page as ConvexMessage[];
  const pending: { args: unknown; resolve: () => void; reject: (err: Error) => void }[] = [];
  const messages = () => applyMessagesOverlays(committed, getCopyOverlays());
  const client: MailSendClient = {
    mutation<Ref extends FunctionReference<"mutation">>(_ref: Ref, args: FunctionArgs<Ref>) {
      return new Promise((resolve, reject) => {
        pending.push({
          args,
          resolve: () => { committed = messages(); resolve(null as never); },
          reject,
        });
      });
    },
  };
  return { actions: mailSendActionsVia(client), messages, committed: () => committed, pending };
}

describe("optimisticMailSend", () => {
  test("discard removes the failed reply before the server answers and restores it on refusal", async () => {
    const clientKey = "send-mail-1";
    const h = makeHarness({
      page: [
        { guid: "gmail-1", text: "Hello" },
        { guid: pendingGuid(clientKey), text: "Draft reply", sendState: "failed" },
      ],
      isDone: true,
      continueCursor: "",
    });

    const call = h.actions.cancel(clientKey);
    expect(h.messages().map((m) => m.guid)).toEqual(["gmail-1"]);

    h.pending[0]!.reject(new Error("server refused"));
    await expect(call).rejects.toThrow("server refused");
    expect(h.messages().map((m) => m.guid)).toEqual(["gmail-1", pendingGuid(clientKey)]);
  });

  test("retry flips failed reply to queued before the server answers and restores failed on refusal", async () => {
    const clientKey = "send-mail-2";
    const h = makeHarness({
      page: [{ guid: pendingGuid(clientKey), text: "Try again", sendState: "failed" }],
      isDone: true,
      continueCursor: "",
    });

    const call = h.actions.retry(clientKey, "retry-1");
    expect(h.messages()[0]?.sendState).toBe("queued");

    h.pending[0]!.reject(new Error("server refused"));
    await expect(call).rejects.toThrow("server refused");
    expect(h.messages()[0]?.sendState).toBe("failed");

    const second = h.actions.retry(clientKey, "retry-2");
    expect(h.messages()[0]?.sendState).toBe("queued");
    h.pending[1]!.resolve();
    await second;
    expect(h.committed()[0]?.sendState).toBe("queued");
  });

  test("retry says when it was tapped, so one made offline can't go out hours later", async () => {
    const clientKey = "send-mail-3";
    const h = makeHarness({ page: [{ guid: pendingGuid(clientKey), text: "Try again", sendState: "failed" }], isDone: true, continueCursor: "" });

    const tappedAt = Date.now();
    const call = h.actions.retry(clientKey, "retry-3");
    const args = h.pending[0]!.args as { clientSentAt?: number };
    expect(args.clientSentAt).toBeGreaterThanOrEqual(tappedAt);
    expect(args.clientSentAt).toBeLessThanOrEqual(Date.now());
    h.pending[0]!.resolve();
    await call;
  });
});
