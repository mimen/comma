import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { ALLOWED_EMAIL } from "../_lib/authed";
import schema from "../schema";
import type { CommaOutboxPayload } from "../schema/comma/validators";
import { normalizeModules } from "../test-utils.vitest";

import { ALREADY_SCHEDULED, ALREADY_SENT, STILL_CHECKING } from "./enqueue";

/** iMessage commands that leave no bubble: when an answer is lost, doing the same again must not deliver twice. */
const modules = normalizeModules(import.meta.glob("../**/*.*s"), import.meta.url);
const CHAT = "iMessage;-;+15550001111";
const MINUTE = 60_000;
beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.now() }); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function setup() {
  const t = convexTest(schema, modules);
  const userId = await t.run((ctx) => ctx.db.insert("users", { email: ALLOWED_EMAIL }));
  const as = t.withIdentity({ subject: `${userId}|session` });
  const chat = (address: string) => t.run((ctx) => ctx.db.insert("comma_conversations", {
    conversationKey: `dm:${address}`, primaryChatGuid: `iMessage;-;${address}`, chatGuids: [`iMessage;-;${address}`], displayName: address, isGroup: false,
    participants: [{ address, name: null }], lastMessageAt: Date.now(), isSpam: false, hasGroupPhoto: false, updatedAt: 1,
  }));
  const c = await chat("+15550001111");
  const storageId = await t.run((ctx) => ctx.storage.store(new Blob(["x"], { type: "image/png" })));
  await t.run((ctx) => ctx.db.insert("comma_uploads", { storageId, filename: "a.png", mimeType: "image/png", totalBytes: 1, createdAt: Date.now() }));
  let keys = 0;
  const send = async (payload: CommaOutboxPayload) => {
    const clientKey = `k${++keys}`;
    await as.mutation(api.comma.outbox.enqueue, { clientKey, ...(payload.kind === "createChat" ? {} : { conversationId: c }), payload });
    return clientKey;
  };
  /** The Mini takes the command and its answer never arrives. */
  const lose = async (payload: CommaOutboxPayload) => {
    const clientKey = await send(payload);
    const [claim] = await t.mutation(internal.comma.outbox.claimOutbox, { now: Date.now(), leaseMs: 1000, limit: 10, lane: "imessage" });
    await t.mutation(internal.comma.outbox.completeOutbox, { clientKey, claimToken: claim!.claimToken!, status: "unknown", error: "timed out" });
  };
  const arrives = (conversationId: Id<"comma_conversations">, text: string, file?: string, { guid = `real-${text}${file ?? ""}`, error = 0, clientKey }: { guid?: string; error?: number; clientKey?: string } = {}) => t.run(async (ctx) => {
    await ctx.db.insert("comma_messages", { guid, conversationId, chatGuid: CHAT, dateCreated: Date.now(), isFromMe: true, text, service: "iMessage",
      error, ...(clientKey ? { clientKey } : {}), edited: false, retracted: false, isTapback: false, reactions: [], isGroupEvent: false, mentions: [], attachmentGuids: file ? [`f-${file}`] : [], sourceVersion: 1 });
    if (file) await ctx.db.insert("comma_attachments", { guid: `f-${file}`, messageGuid: guid, conversationId, mimeType: "image/png", imessage: { transferName: file, isSticker: false, isOnDisk: true }, hideAttachment: false, sourceVersion: 1 });
  });
  const scheduled = (status: "pending" | "in-progress" | "complete" | "interrupted" | "failed", sendAt: number, text: string) => t.run((ctx) => ctx.db.insert("comma_scheduled", {
    platform: "imessage", bbId: 7, conversationId: c, chatGuid: CHAT, text, sendAt, status, updatedAt: Date.now() }));
  return { t, c, chat, storageId, send, lose, arrives, scheduled };
}

const newChat = { kind: "createChat" as const, addresses: ["+15550009999"], text: "Doors at nine" };
const later = () => ({ kind: "schedule" as const, text: "Happy birthday", sendAt: Date.now() + 60 * MINUTE });

test("every kind without a bubble is refused while its lost answer is being looked for, then goes once", async () => {
  const { storageId, lose, send } = await setup();
  const kinds: CommaOutboxPayload[] = [newChat, later(), { kind: "createFaceTimeLink" },
    { kind: "sendContact", name: "Sam", address: "+15550003333" }, { kind: "sendAttachment", storageId, filename: "a.png", mimeType: "image/png", isAudioMessage: false }];
  for (const payload of kinds) {
    await lose(payload);
    await expect(send(payload), payload.kind).rejects.toThrow(STILL_CHECKING);
  }
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  for (const payload of kinds) {
    await send(payload);
    // That answered the lost one, so sending the same thing again on purpose is not held back by it.
    await send(payload);
  }
});

test("something else sent meanwhile is not held back", async () => {
  const { lose, send } = await setup();
  await lose(newChat);
  await send({ ...newChat, text: "Doors at ten" });
  await send({ ...newChat, addresses: ["+15550008888"] });
  await lose(later());
  await send({ ...later(), text: "Happy new year" });
});

test("a new chat that turns up in Comma is never sent again, however late", async () => {
  const { chat, lose, send, arrives } = await setup();
  await lose(newChat);
  await arrives(await chat("+15550009999"), "Doors at nine");
  vi.setSystemTime(Date.now() + 10 * MINUTE);
  await expect(send(newChat)).rejects.toThrow(ALREADY_SENT);
});

test("a file that turns up in the conversation is not sent again; another file there doesn't count", async () => {
  const { c, storageId, lose, send, arrives } = await setup();
  const photo = { kind: "sendAttachment" as const, storageId, filename: "a.png", mimeType: "image/png", isAudioMessage: false };
  await lose(photo);
  await arrives(c, "", "b.png");
  await expect(send(photo)).rejects.toThrow(STILL_CHECKING);
  await arrives(c, "", "a.png");
  vi.setSystemTime(Date.now() + 10 * MINUTE);
  await expect(send(photo)).rejects.toThrow(ALREADY_SENT);
});

test("a Send later that was saved can't be scheduled again, for that time or another", async () => {
  const { lose, send, scheduled } = await setup();
  await lose(later());
  await scheduled("pending", later().sendAt, "Happy birthday");
  vi.setSystemTime(Date.now() + 10 * MINUTE);
  await expect(send(later())).rejects.toThrow(ALREADY_SCHEDULED);
  await expect(send({ ...later(), sendAt: Date.now() + 120 * MINUTE })).rejects.toThrow(ALREADY_SCHEDULED);
});

test.each(["sendScheduledNow", "editScheduled"] as const)("%s on a scheduled text that may have gone out waits for its copy, and is refused once it is there", async (kind) => {
  const { c, send, arrives, scheduled } = await setup();
  const again = (): CommaOutboxPayload => kind === "sendScheduledNow" ? { kind, bbId: 7 } : { kind, bbId: 7, text: "See you then!", sendAt: Date.now() + 60 * MINUTE };
  await scheduled("interrupted", Date.now(), "See you then");
  await expect(send(again())).rejects.toThrow(STILL_CHECKING);
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  await send(again());
  vi.setSystemTime(Date.now() - 4 * MINUTE);
  await arrives(c, "See you then");
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  await expect(send(again())).rejects.toThrow(ALREADY_SENT);
});

test("a scheduled text that certainly failed can be sent at once", async () => {
  const { send, scheduled } = await setup();
  await scheduled("failed", Date.now(), "See you then");
  await send({ kind: "sendScheduledNow", bbId: 7 });
});

test("the same new chat typed another way is still the same new chat", async () => {
  const { chat, lose, send, arrives } = await setup();
  await lose({ ...newChat, addresses: ["(555) 000-9999"] });
  await expect(send({ ...newChat, addresses: ["+15550009999"] })).rejects.toThrow(STILL_CHECKING);
  await arrives(await chat("+15550009999"), "Doors at nine");
  await expect(send({ ...newChat, addresses: ["555-000-9999"] })).rejects.toThrow(ALREADY_SENT);
  await lose({ ...newChat, addresses: ["Sam@Example.com"] });
  await expect(send({ ...newChat, addresses: ["sam@example.com"] })).rejects.toThrow(STILL_CHECKING);
});

test("a copy Messages couldn't deliver doesn't stop the user trying again", async () => {
  const { c, chat, lose, send, arrives, scheduled } = await setup();
  await lose(newChat);
  await arrives(await chat("+15550009999"), "Doors at nine", undefined, { error: 22 });
  await scheduled("interrupted", Date.now(), "See you then");
  await arrives(c, "See you then", undefined, { error: 22 });
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  await send(newChat);
  await send({ kind: "sendScheduledNow", bbId: 7 });
});

test("another picture with the same name that went out doesn't stop one that didn't", async () => {
  const { c, storageId, lose, send, arrives } = await setup();
  const photo = { kind: "sendAttachment" as const, storageId, filename: "image.png", mimeType: "image/png", isAudioMessage: false };
  await lose(photo);
  await arrives(c, "", "image.png", { clientKey: "another-send" });
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  await send(photo);
});

test.each(["in-progress", "interrupted", "complete"] as const)("a Send later that was saved and is %s can't be scheduled again", async (status) => {
  const { lose, send, scheduled } = await setup();
  const soon = { ...later(), sendAt: Date.now() + 5 * MINUTE };
  await lose(soon);
  await scheduled(status, soon.sendAt, soon.text);
  vi.setSystemTime(soon.sendAt + 5_000);
  await expect(send(later())).rejects.toThrow(ALREADY_SCHEDULED);
});

const sendNow = { kind: "sendScheduledNow" as const, bbId: 7 };
const editIt = () => ({ kind: "editScheduled" as const, bbId: 7, text: "See you then!", sendAt: Date.now() + 60 * MINUTE });

test("a scheduled text whose time has come counts as maybe sent before the Mini says so", async () => {
  const { c, send, arrives, scheduled } = await setup();
  await scheduled("pending", Date.now(), "See you then");
  for (const again of [sendNow, editIt()]) await expect(send(again)).rejects.toThrow(STILL_CHECKING);
  await arrives(c, "See you then");
  for (const again of [sendNow, editIt()]) await expect(send(again)).rejects.toThrow(ALREADY_SENT);
});

test("a Send now whose answer was lost holds back another one, and an Edit, until it is known", async () => {
  const { c, lose, send, arrives, scheduled } = await setup();
  await scheduled("pending", Date.now() + 60 * MINUTE, "See you then");
  await lose(sendNow);
  for (const again of [sendNow, editIt()]) await expect(send(again)).rejects.toThrow(STILL_CHECKING);
  vi.setSystemTime(Date.now() + 4 * MINUTE);
  await send(editIt());
  await arrives(c, "See you then");
  for (const again of [sendNow, editIt()]) await expect(send(again)).rejects.toThrow(ALREADY_SENT);
});
