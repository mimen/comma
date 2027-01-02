import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { normalizePhone } from "../../apps/imsg/shared/address";
import { PROFILES } from "../../apps/imsg/shared/platform-profile";
import { api, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { ALLOWED_EMAIL } from "../_lib/authed";
import schema from "../schema";
import { normalizeModules } from "../test-utils.vitest";

import { ALREADY_SENT, STILL_CHECKING } from "./enqueue";
import { displayPhone } from "./t3Drafts";

const modules = normalizeModules(import.meta.glob("../**/*.*s"), import.meta.url);
const SECRET = "t3-secret";
const SAM = "sam@venue.test";
const MAILBOX = "milad@mail.test";
const previous = process.env.COMMA_T3_SECRET;

beforeEach(() => {
  process.env.COMMA_T3_SECRET = SECRET;
  // A queued send wakes its lane on a timer; held, it never runs after the test's transaction is gone.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (previous === undefined) delete process.env.COMMA_T3_SECRET;
  else process.env.COMMA_T3_SECRET = previous;
});

const ROUTES = ["upload-url", "read", "history", "status", "replies", "prepare", "update", "send", "discard", "release"] as const;

async function setup() {
  const t = convexTest(schema, modules);
  const conversationId = await t.run((ctx) => ctx.db.insert("comma_conversations", {
    platform: "imessage", conversationKey: "dm:+14155550142", primaryChatGuid: "iMessage;-;+14155550142", chatGuids: ["iMessage;-;+14155550142"],
    displayName: "Alex", isGroup: false, participants: [{ address: "+14155550142", name: null }], lastMessageAt: 1, isSpam: false, updatedAt: 1,
  }));
  await t.run((ctx) => ctx.db.insert("comma_chat_aliases", { platform: "imessage", chatGuid: "iMessage;-;+14155550142", conversationId, service: "iMessage" }));
  const call = async (route: string, body: unknown, token: string | null = SECRET) => {
    const response = await t.fetch(`/comma/t3-drafts/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> & { [key: string]: never } };
  };
  const drafts = () => t.run((ctx) => ctx.db.query("comma_drafts").collect());
  const outbox = () => t.run((ctx) => ctx.db.query("comma_outbox").collect());
  const store = (text: string) => t.run((ctx) => ctx.storage.store(new Blob([text], { type: "text/plain" })));
  return { t, conversationId, call, drafts, outbox, store };
}

type Prepared = { conversationId: Id<"comma_conversations">; draftId: Id<"comma_drafts">; updatedAt: number };

describe("auth", () => {
  test.each(ROUTES)("%s: 401 on a missing or wrong token, 503 when the secret is unset", async (route) => {
    const { call } = await setup();
    expect((await call(route, {}, null)).status).toBe(401);
    expect((await call(route, {}, "wrong")).status).toBe(401);
    delete process.env.COMMA_T3_SECRET;
    expect((await call(route, {})).status).toBe(503);
  });

  test("upload-url answers a URL", async () => {
    const { call } = await setup();
    const { status, body } = await call("upload-url", {});
    expect(status).toBe(200);
    expect(typeof body.uploadUrl).toBe("string");
  });
});

test("history pages only the current card's visible conversation without changing its read state", async () => {
  const { call, drafts, outbox, conversationId, t } = await setup();
  const { draftId, updatedAt } = (await call("prepare", { to: conversationId, text: "reply" })).body as unknown as Prepared;
  const args = { conversationId, draftId, updatedAt };
  const before = await drafts();
  const other = await t.run(async (ctx) => {
    const other = await ctx.db.insert("comma_conversations", {
      platform: "imessage", conversationKey: "other", displayName: "Other", isGroup: false, participants: [], lastMessageAt: 1, isSpam: false, updatedAt: 1,
    });
    for (let i = 1; i <= 24; i++) {
      await ctx.db.insert("comma_messages", {
        guid: String(i), conversationId: i === 24 ? other : conversationId, dateCreated: i, isFromMe: i % 2 === 0,
        text: String(i), edited: false, retracted: i === 23, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0,
      });
    }
    return other;
  });
  expect((await call("history", { ...args, conversationId: other })).status).toBe(412);
  expect((await call("history", { ...args, updatedAt: updatedAt - 1 })).status).toBe(412);
  const page = (await call("history", args)).body;
  expect(page.messages).toHaveLength(20);
  expect(page.messages).toMatchObject(Array.from({ length: 20 }, (_, i) => ({ text: String(i + 3), sentAt: i + 3, isFromMe: i % 2 === 1 })));
  const older = await call("history", { ...args, cursor: page.nextCursor });
  expect(older.body.messages).toMatchObject([{ text: "1" }, { text: "2" }]);
  expect(older.body.nextCursor).toBeUndefined();
  expect(await drafts()).toEqual(before);
  expect(await outbox()).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query("comma_conversation_state").collect())).toEqual([]);
});

test("read returns only the exact current agent draft without rewriting or sending", async () => {
  const { call, drafts, outbox, conversationId, store, t } = await setup();
  const storageId = await store("plan");
  const { draftId, updatedAt } = (await call("prepare", {
    to: conversationId, text: " Exact ", note: "private", attachments: [{ storageId, filename: "plan.txt", mimeType: "text/plain" }],
  })).body as unknown as Prepared;
  const before = await drafts();
  const args = { conversationId, draftId, updatedAt, recipientAddress: "(415) 555-0142" };
  expect(await call("read", args)).toEqual({ status: 200, body: {
    conversationId, draftId, updatedAt, source: "agent", text: " Exact ", platform: "imessage",
    recipient: { name: args.recipientAddress, address: args.recipientAddress }, path: `/c/${conversationId}`,
    attachments: [{ filename: "plan.txt" }], baseline: { messageId: null, at: null }, direct: true,
  } });
  const other = await t.run((ctx) => ctx.db.insert("comma_drafts", { conversationId, text: "other", source: "agent", updatedAt }));
  await t.run((ctx) => ctx.db.delete(other));
  for (const change of [{ draftId: other }, { updatedAt: updatedAt + 1 }, { recipientAddress: "another" }]) {
    expect(await call("read", { ...args, ...change })).toEqual({ status: 412, body: { error: "draft_mismatch" } });
  }
  expect((await call("read", { ...args, force: true })).status).toBe(400);
  expect(await drafts()).toEqual(before);
  await t.run((ctx) => ctx.db.patch(draftId, { source: "user" }));
  expect((await call("read", args)).status).toBe(412);
  expect(await outbox()).toEqual([]);
});

describe("prepare", () => {
  test("places an agent draft, records its files, and names the recipient as Comma shows them", async () => {
    const { t, call, conversationId, drafts, store } = await setup();
    const storageId = await store("plan");
    const { status, body } = await call("prepare", {
      to: "(415) 555-0142", text: "Sounds good", note: "why", attachments: [{ storageId, filename: "plan.txt", mimeType: "text/plain" }],
    });
    expect(status).toBe(200);
    expect(body).toMatchObject({
      conversationId, platform: "imessage", recipient: { name: "(415) 555-0142", address: "(415) 555-0142" },
      attachments: [{ filename: "plan.txt" }], path: `/c/${conversationId}`,
    });
    expect(body.subject).toBeUndefined();
    const [draft] = await drafts();
    expect(draft).toMatchObject({ _id: body.draftId, text: "Sounds good", note: "why", source: "agent", updatedAt: body.updatedAt });
    expect(draft!.attachments).toEqual([{ storageId, filename: "plan.txt", mimeType: "text/plain", size: 4 }]);
    expect(await t.run((ctx) => ctx.db.query("comma_uploads").collect())).toHaveLength(1);
    // A chat GUID and the conversation id reach the same conversation.
    expect((await call("prepare", { to: "iMessage;-;+14155550142", text: "again" })).body.conversationId).toBe(conversationId);
    expect((await call("prepare", { to: conversationId, text: "again" })).body.conversationId).toBe(conversationId);
  });

  test("404 for no conversation, 400 on invalid recipient or bad body, 409 over the user's draft unless forced", async () => {
    const { call, conversationId, t } = await setup();
    expect(await call("prepare", { to: "+15559990000", text: "hi" })).toEqual({
      status: 400,
      body: { error: "invalid_recipient", detail: "Invalid phone number or email" },
    });
    expect(await call("prepare", { to: "abcdefghijklmnopqrstuvwxyz12", text: "hi" })).toEqual({
      status: 404,
      body: { error: "no_conversation" },
    });
    await t.run((ctx) => ctx.db.insert("comma_drafts", { conversationId, text: "mine", updatedAt: 1, source: "user" }));
    expect(await call("prepare", { to: conversationId, text: "hi" })).toEqual({ status: 409, body: { error: "user_draft" } });
    expect((await call("prepare", { to: conversationId, text: "hi", force: true })).status).toBe(200);
    expect((await call("prepare", { to: conversationId })).status).toBe(400);
    expect((await call("prepare", { to: conversationId, text: " " })).status).toBe(400);
    expect((await call("prepare", { to: conversationId, text: "hi", extra: 1 })).status).toBe(400);
  });

  test("409 over another bot's or agent chat's draft unless forced, while same bot updates in place", async () => {
    const { call, conversationId, drafts, t } = await setup();
    expect((await call("prepare", { to: conversationId, text: "Pluto reply", note: "Pluto PLUTO-12" })).status).toBe(200);

    // Different bot rejected with 409 and existingNote; existing draft untouched.
    expect(await call("prepare", { to: conversationId, text: "Sav reply", note: "SAV-1" })).toEqual({
      status: 409,
      body: { error: "agent_draft", existingNote: "Pluto PLUTO-12" },
    });
    expect((await drafts())[0]).toMatchObject({ text: "Pluto reply", note: "Pluto PLUTO-12" });

    // Same bot (same or different item number) succeeds without force.
    expect((await call("prepare", { to: conversationId, text: "Pluto v2", note: "PLUTO-12" })).status).toBe(200);
    expect((await call("prepare", { to: conversationId, text: "Pluto v3", note: "PLUTO-14" })).status).toBe(200);
    expect((await drafts())[0]).toMatchObject({ text: "Pluto v3", note: "PLUTO-14" });

    // Unlabelled note cannot overwrite a bot-owned draft without force.
    expect(await call("prepare", { to: conversationId, text: "Unlabelled" })).toEqual({
      status: 409,
      body: { error: "agent_draft", existingNote: "PLUTO-14" },
    });

    // Force succeeds across bots.
    expect((await call("prepare", { to: conversationId, text: "WV reply", note: "WV-29", force: true })).status).toBe(200);
    expect((await drafts())[0]).toMatchObject({ text: "WV reply", note: "WV-29" });

    // In-app agent chat draft without note returns 409 without existingNote.
    const chatId = await t.run((ctx) => ctx.db.insert("comma_agent_chats", {
      conversationId, state: "idle", model: "m", effort: "high", createdAt: 1, updatedAt: 1,
    }));
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("comma_drafts").collect();
      await ctx.db.patch(row!._id, { text: "In-app draft", note: undefined, agentChatId: chatId });
    });
    expect(await call("prepare", { to: conversationId, text: "CLI reply", note: "SAV-1" })).toEqual({
      status: 409,
      body: { error: "agent_draft" },
    });
    expect((await call("prepare", { to: conversationId, text: "CLI reply", note: "SAV-1", force: true })).status).toBe(200);
  });
});

describe("update and discard", () => {
  test("an edit is the user's; a draft that is gone says so", async () => {
    const { call, drafts } = await setup();
    const prepared = (await call("prepare", { to: "+14155550142", text: "draft" })).body as unknown as Prepared;
    const now = vi.spyOn(Date, "now").mockReturnValue(prepared.updatedAt + 10);
    const saved = await call("update", { conversationId: prepared.conversationId, draftId: prepared.draftId, text: "edited" });
    expect(saved).toEqual({ status: 200, body: { status: "saved", updatedAt: prepared.updatedAt + 10 } });
    expect((await drafts())[0]).toMatchObject({ text: "edited", source: "user" });
    now.mockRestore();
    const ids = { conversationId: prepared.conversationId, draftId: prepared.draftId };
    expect((await call("discard", ids)).body).toEqual({ status: "discarded" });
    expect(await drafts()).toEqual([]);
    expect((await call("discard", ids)).body).toEqual({ status: "gone" });
    expect((await call("update", { ...ids, text: "late" })).body).toEqual({ status: "gone" });
  });
});

describe("send", () => {
  test("queues the composer's send once, takes the draft away and settles the agent chat that wrote it", async () => {
    const { t, call, drafts, outbox } = await setup();
    const prepared = (await call("prepare", { to: "+14155550142", text: "draft" })).body as unknown as Prepared;
    const chatId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("comma_agent_chats", { conversationId: prepared.conversationId, state: "idle", model: "m", effort: "high", createdAt: 1, updatedAt: 1 });
      await ctx.db.patch(prepared.draftId, { agentChatId: id });
      return id;
    });
    const args = { conversationId: prepared.conversationId, draftId: prepared.draftId, text: " sent text ", baseUpdatedAt: prepared.updatedAt, clientKey: "k1" };
    expect((await call("send", args)).body).toEqual({ status: "queued" });
    expect((await call("send", args)).body).toEqual({ status: "queued" });
    const rows = await outbox();
    expect(rows.map((row) => [row.clientKey, row.payload])).toEqual([["k1", { kind: "send", text: "sent text" }]]);
    expect(await drafts()).toEqual([]);
    expect((await t.run((ctx) => ctx.db.get(chatId)))?.settledAt).toBeTypeOf("number");
    expect((await call("send", { ...args, clientKey: "k2" })).body).toEqual({ status: "gone" });
  });

  test("a draft changed in Comma since T3 read it sends nothing", async () => {
    const { t, call, outbox } = await setup();
    const prepared = (await call("prepare", { to: "+14155550142", text: "draft" })).body as unknown as Prepared;
    await t.run((ctx) => ctx.db.patch(prepared.draftId, { text: "typed in Comma", updatedAt: prepared.updatedAt + 5 }));
    const result = await call("send", { conversationId: prepared.conversationId, draftId: prepared.draftId, text: "draft", baseUpdatedAt: prepared.updatedAt, clientKey: "k" });
    expect(result.body).toEqual({ status: "changed", text: "typed in Comma", updatedAt: prepared.updatedAt + 5 });
    expect(await outbox()).toEqual([]);
  });

  test("files go as the composer sends them: one command each, the text riding the first", async () => {
    const { call, outbox, store } = await setup();
    const [a, b] = [await store("a"), await store("b")];
    const prepared = (await call("prepare", {
      to: "+14155550142", text: "here", attachments: [{ storageId: a, filename: "a.txt", mimeType: "text/plain" }, { storageId: b, filename: "b.txt", mimeType: "text/plain" }],
    })).body as unknown as Prepared;
    await call("send", { conversationId: prepared.conversationId, draftId: prepared.draftId, text: "here", baseUpdatedAt: prepared.updatedAt, clientKey: "f" });
    expect((await outbox()).map((row) => [row.clientKey, row.payload])).toEqual([
      ["f", { kind: "sendAttachment", storageId: a, filename: "a.txt", mimeType: "text/plain", caption: "here", isAudioMessage: false }],
      ["f:1", { kind: "sendAttachment", storageId: b, filename: "b.txt", mimeType: "text/plain", isAudioMessage: false }],
    ]);
  });
});

describe("gmail", () => {
  async function gmailThread() {
    const ctx = await setup();
    const conversationId = await ctx.t.run(async (db) => {
      const accountId = await db.db.insert("comma_accounts", { platform: "gmail", externalId: MAILBOX, label: MAILBOX, selfHandles: [MAILBOX], health: "ok", createdAt: 1 });
      const id = await db.db.insert("comma_conversations", {
        platform: "gmail", accountId, conversationKey: "t-doors", kind: "emailThread", displayName: "Sam Lee", isGroup: false,
        participants: [{ address: SAM, name: "Sam Lee" }], lastMessageAt: 2, isSpam: false, updatedAt: 1, unlisted: true,
        gmail: { threadId: "t-doors", subject: "Doors", inInbox: true, bulk: false },
      });
      const message = (guid: string, dateCreated: number, isFromMe: boolean, gmail: { from: { address: string; name: string | null }; to: { address: string; name: string | null }[]; cc: { address: string; name: string | null }[] }) =>
        db.db.insert("comma_messages", {
          platform: "gmail", accountId, guid, conversationId: id, dateCreated, isFromMe, text: "x", subject: "Doors", edited: false, retracted: false,
          isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0, gmail: { ...gmail, bulk: false },
        });
      await message("m0", 1, true, { from: { address: MAILBOX, name: "Milad" }, to: [{ address: SAM, name: "Sam Lee" }], cc: [] });
      await message("m1", 2, false, { from: { address: SAM, name: "Sam Lee" }, to: [{ address: MAILBOX, name: null }], cc: [{ address: "pat@agency.test", name: null }] });
      return id;
    });
    return { ...ctx, conversationId };
  }

  async function seedGmailDraft(
    t: Awaited<ReturnType<typeof setup>>["t"],
    conversationId: Id<"comma_conversations">,
    opts: { text: string; source?: "user" | "agent"; note?: string; attachments?: { storageId: Id<"_storage">; filename: string; mimeType: string; size: number }[]; gmailTarget?: { replyToGuid: string; to: string[]; cc: string[] } },
  ) {
    const updatedAt = Date.now();
    const draftId = await t.run((ctx) => ctx.db.insert("comma_drafts", {
      conversationId, text: opts.text, updatedAt, source: opts.source ?? "agent",
      ...(opts.note ? { note: opts.note } : {}),
      ...(opts.attachments ? { attachments: opts.attachments } : {}),
      ...(opts.gmailTarget ? { gmailTarget: opts.gmailTarget } : {}),
    }));
    return { conversationId, draftId, updatedAt };
  }

  test("prepare refuses Gmail conversations with 422 gmail_unsupported before touching drafts or uploads, even with force", async () => {
    const { t, call, conversationId, drafts, store } = await gmailThread();
    const storageId = await store("pdf");
    // Existing user draft is untouched even with force: true.
    await seedGmailDraft(t, conversationId, { text: "Milad's typed reply", source: "user" });
    expect(await call("prepare", {
      to: conversationId, text: "Overwrite attempt", force: true,
      attachments: [{ storageId, filename: "a.pdf", mimeType: "application/pdf" }],
    })).toEqual({ status: 422, body: { error: "gmail_unsupported" } });
    expect(await drafts()).toMatchObject([{ text: "Milad's typed reply", source: "user" }]);
    expect(await t.run((ctx) => ctx.db.query("comma_uploads").collect())).toEqual([]);

    // Existing bot draft is also untouched without force.
    await t.run(async (ctx) => {
      const existing = await ctx.db.query("comma_drafts").collect();
      for (const row of existing) await ctx.db.delete(row._id);
    });
    await seedGmailDraft(t, conversationId, { text: "Earlier bot email", source: "agent", note: "UW-1" });
    expect(await call("prepare", { to: conversationId, text: "New bot email" }))
      .toEqual({ status: 422, body: { error: "gmail_unsupported" } });
    expect(await drafts()).toMatchObject([{ text: "Earlier bot email", source: "agent", note: "UW-1" }]);
  });

  test("existing Gmail draft send queues the composer's email with a subject override", async () => {
    const { t, call, conversationId, outbox, store } = await gmailThread();
    const storageId = await store("pdf");
    await t.run((ctx) => ctx.db.insert("comma_uploads", { storageId, filename: "a.pdf", mimeType: "application/pdf", totalBytes: 3, createdAt: 1 }));
    const prepared = await seedGmailDraft(t, conversationId, {
      text: "8 works",
      attachments: [{ storageId, filename: "a.pdf", mimeType: "application/pdf", size: 3 }],
      gmailTarget: { replyToGuid: "m1", to: [`Sam Lee <${SAM}>`], cc: ["pat@agency.test"] },
    });
    const sent = await call("send", { conversationId, draftId: prepared.draftId, text: "8 works", subject: "Re: Doors at 8", baseUpdatedAt: prepared.updatedAt, clientKey: "g" });
    expect(sent.body).toEqual({ status: "queued" });
    expect((await outbox())[0]?.payload).toEqual({
      kind: "send", text: "8 works", replyToGuid: "m1",
      email: { to: ["Sam Lee <sam@venue.test>"], cc: ["pat@agency.test"], subject: "Re: Doors at 8", attachments: [{ storageId, filename: "a.pdf", mimeType: "application/pdf" }] },
    });
  });

  test("a follow-up on the user's own email to several people names everyone the send goes to", async () => {
    const { t, call, conversationId, outbox } = await gmailThread();
    const DANA = "dana@agency.test";
    await t.run(async (ctx) => {
      const thread = (await ctx.db.get(conversationId))!;
      await ctx.db.insert("comma_messages", {
        platform: "gmail", accountId: thread.accountId, guid: "m2", conversationId, dateCreated: 3, isFromMe: true, text: "x", subject: "Doors",
        edited: false, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0,
        gmail: { from: { address: MAILBOX, name: "Milad" }, to: [{ address: SAM, name: "Sam Lee" }, { address: DANA, name: null }], cc: [], bulk: false },
      });
    });
    const prepared = await seedGmailDraft(t, conversationId, { text: "Any news?" });
    await call("send", { conversationId, draftId: prepared.draftId, text: "Any news?", baseUpdatedAt: prepared.updatedAt, clientKey: "g" });
    expect((await outbox())[0]?.payload).toMatchObject({ email: { to: ["Sam Lee <sam@venue.test>", DANA], cc: [] } });
  });

  describe("a thread with several people", () => {
    const PAT = "pat@agency.test";
    const KIM = "kim@venue.test";
    const OTHER_MAILBOX = "milad@work.test";
    const FULL_LINE = `${SAM}, ${KIM}, Cc: ${PAT}`;
    /** Sam writes to the user, the user's other mailbox and Kim, with Pat and an alias of the user's on Cc. */
    async function busyThread() {
      const ctx = await gmailThread();
      await ctx.t.run(async (db) => {
        await db.db.insert("comma_accounts", { platform: "gmail", externalId: OTHER_MAILBOX, label: OTHER_MAILBOX, selfHandles: [OTHER_MAILBOX, "hello@work.test"], health: "ok", createdAt: 1 });
        const last = (await db.db.query("comma_messages").collect()).find(({ guid }) => guid === "m1")!;
        await db.db.patch(last._id, { gmail: {
          from: { address: SAM, name: "Sam Lee" }, bulk: false,
          to: [{ address: MAILBOX, name: null }, { address: "Milad@Work.test", name: "Milad" }, { address: KIM, name: "Ortiz, Kim" }],
          cc: [{ address: PAT, name: null }, { address: "hello@work.test", name: null }],
        } });
      });
      const prepare = async () => ({
        ...(await seedGmailDraft(ctx.t, ctx.conversationId, {
          text: "8 works",
          gmailTarget: { replyToGuid: "m1", to: [`Sam Lee <${SAM}>`, `"Ortiz, Kim" <${KIM}>`], cc: [PAT] },
        })),
        recipient: { address: FULL_LINE },
      });
      const send = (prepared: { conversationId: Id<"comma_conversations">; draftId: Id<"comma_drafts">; updatedAt: number }, more: object = {}) => ctx.call("send", {
        conversationId: ctx.conversationId, draftId: prepared.draftId, text: "8 works", baseUpdatedAt: prepared.updatedAt, clientKey: "g", ...more,
      });
      return { ...ctx, prepare, send };
    }

    test("the card shows everyone, the send goes to exactly them, and never to the user's own addresses", async () => {
      const { prepare, send, outbox } = await busyThread();
      const prepared = await prepare();
      expect(prepared.recipient.address).toBe(`${SAM}, ${KIM}, Cc: ${PAT}`);
      expect((await send(prepared, { recipientAddress: `${SAM}, Cc: ${PAT}` })).status).toBe(422);
      expect(await outbox()).toEqual([]);
      expect((await send(prepared, { recipientAddress: prepared.recipient.address })).body).toEqual({ status: "queued" });
      expect((await outbox())[0]?.payload).toMatchObject({ email: { to: ["Sam Lee <sam@venue.test>", `"Ortiz, Kim" <${KIM}>`], cc: [PAT] } });
    });

    test("read takes the full list however it is written, and no shorter one", async () => {
      const { prepare, call } = await busyThread();
      const { conversationId, draftId, updatedAt, recipient } = await prepare();
      const read = (recipientAddress: string) => call("read", { conversationId, draftId, updatedAt, recipientAddress });
      for (const line of [recipient.address, `${PAT}, ${KIM}, Sam@Venue.test`])
        expect((await read(line)).body).toMatchObject({ recipient: { address: line }, text: "8 works" });
      for (const line of [SAM, `${SAM}, ${KIM}`, `${recipient.address}, new@venue.test`]) expect((await read(line)).status).toBe(412);
    });

    test("a draft pinned to the sender alone is not sent, keeps its words, and goes out once drafted again", async () => {
      const { t, prepare, send, outbox, drafts } = await busyThread();
      const prepared = await prepare();
      await t.run((ctx) => ctx.db.patch(prepared.draftId, { gmailTarget: { replyToGuid: "m1", to: [`Sam Lee <${SAM}>`], cc: [] } }));
      for (const more of [{}, { recipientAddress: SAM }]) {
        const refused = await send(prepared, more);
        expect(refused.status).toBe(422);
        expect(refused.body.error).toContain(`leave out ${KIM}, ${PAT}`);
      }
      expect(await outbox()).toEqual([]);
      expect(await drafts()).toMatchObject([{ text: "8 works" }]);
      await t.run((ctx) => ctx.db.patch(prepared.draftId, {
        gmailTarget: { replyToGuid: "m1", to: [`Sam Lee <${SAM}>`, `"Ortiz, Kim" <${KIM}>`], cc: [PAT] },
      }));
      expect((await send(prepared, { recipientAddress: prepared.recipient.address })).body).toEqual({ status: "queued" });
    });
  });

  test("without an override the reply subject is Comma's", async () => {
    const { t, call, conversationId, outbox } = await gmailThread();
    const prepared = await seedGmailDraft(t, conversationId, { text: "ok" });
    await call("send", { conversationId, draftId: prepared.draftId, text: "ok", baseUpdatedAt: prepared.updatedAt, clientKey: "g" });
    expect((await outbox())[0]?.payload).toMatchObject({ email: { subject: "Re: Doors" } });
  });
});

describe("slack attachments", () => {
  async function slackDm() {
    const ctx = await setup();
    const conversationId = await ctx.t.run(async (db) => {
      const accountId = await db.db.insert("comma_accounts", {
        platform: "slack", externalId: "T1", label: "AUF", selfHandles: ["slack:U0ME"], health: "ok", createdAt: 1,
      });
      return await db.db.insert("comma_conversations", {
        platform: "slack", accountId, conversationKey: "im:D1", kind: "dm", displayName: "Sam Lee", isGroup: false,
        participants: [{ address: "slack:U0SAM", name: "Sam Lee" }], lastMessageAt: 2, isSpam: false, updatedAt: 1,
        slack: { channel: "D1" },
      });
    });
    return { ...ctx, conversationId };
  }

  test("Slack draft with caption + PNG + ZIP sends ONE sendAttachment with extraFiles and retries cleanly", async () => {
    const { t, call, conversationId, outbox, store } = await slackDm();
    const pngId = await store("png");
    const zipId = await store("zip");
    const prepared = await call("prepare", {
      to: conversationId,
      text: "Updated assets",
      attachments: [
        { storageId: pngId, filename: "flyer.png", mimeType: "image/png" },
        { storageId: zipId, filename: "deliverables.zip", mimeType: "application/zip" },
      ],
    });
    expect(prepared.status).toBe(200);
    const card = prepared.body as unknown as Prepared & { baseline: { messageId: string | null; at: number | null } };
    const args = { conversationId, draftId: card.draftId, text: "Updated assets", baseUpdatedAt: card.updatedAt, clientKey: "sl-1", baseline: card.baseline };
    expect((await call("send", args)).body).toEqual({ status: "queued" });
    expect((await outbox()).map((row) => [row.clientKey, row.payload])).toEqual([
      ["sl-1", {
        kind: "sendAttachment",
        storageId: pngId,
        filename: "flyer.png",
        mimeType: "image/png",
        caption: "Updated assets",
        isAudioMessage: false,
        extraFiles: [{ storageId: zipId, filename: "deliverables.zip", mimeType: "application/zip" }],
      }],
    ]);

    // A failed Slack sendAttachment retries preserving extraFiles and updating caption.
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("comma_outbox").collect();
      await ctx.db.patch(row!._id, { status: "failed", error: "Slack file upload failed" });
    });
    expect((await call("send", { ...args, text: "Revised caption", attempt: 2 })).body).toEqual({ status: "queued" });
    expect((await outbox()).map((row) => [row.clientKey, row.payload])).toEqual([
      ["sl-1", {
        kind: "sendAttachment",
        storageId: pngId,
        filename: "flyer.png",
        mimeType: "image/png",
        caption: "Updated assets",
        isAudioMessage: false,
        extraFiles: [{ storageId: zipId, filename: "deliverables.zip", mimeType: "application/zip" }],
      }],
      ["sl-1:retry:2", {
        kind: "sendAttachment",
        storageId: pngId,
        filename: "flyer.png",
        mimeType: "image/png",
        caption: "Revised caption",
        isAudioMessage: false,
        extraFiles: [{ storageId: zipId, filename: "deliverables.zip", mimeType: "application/zip" }],
      }],
    ]);
  });

  test("prepare returns HTTP 422 before recording uploads when a platform disables attachments", async () => {
    const { t, call, conversationId, drafts, store } = await slackDm();
    const pngId = await store("png");
    const original = PROFILES.slack.features.attachments;
    PROFILES.slack.features.attachments = { ...original, services: [], soon: "Not in Comma's Slack yet" };
    try {
      const res = await call("prepare", {
        to: conversationId,
        text: "with file",
        attachments: [{ storageId: pngId, filename: "flyer.png", mimeType: "image/png" }],
      });
      expect(res.status).toBe(422);
      expect(String(res.body.error)).toContain("Not in Comma's Slack yet");
      expect(await drafts()).toEqual([]);
      expect(await t.run((ctx) => ctx.db.query("comma_uploads").collect())).toEqual([]);
    } finally {
      PROFILES.slack.features.attachments = original;
    }
  });
});

test("displayPhone formats a number for its region", () => {
  expect(displayPhone("+14155550142")).toBe("(415) 555-0142");
  expect(displayPhone("4155550142")).toBe("(415) 555-0142");
  expect(displayPhone("+442079460958")).toBe("+44 20 7946 0958");
  expect(displayPhone("12345")).toBe("12345");
});

describe("what became of a draft", () => {
  type Row = Partial<Doc<"comma_messages">>;
  const NONE = { messageId: null, at: null };

  async function drafted(text = "See you at 8") {
    const base = await setup();
    const { t, call, conversationId } = base;
    let guid = 0;
    const message = (dateCreated: number, row: Row = {}) => t.run((ctx) => ctx.db.insert("comma_messages", {
      platform: "imessage", guid: `m${++guid}`, conversationId, dateCreated, isFromMe: true, text: "x", edited: false, retracted: false, isGroupEvent: false,
      mentions: [], attachmentGuids: [], sourceVersion: 0, imessage: { chatGuid: "iMessage;-;+14155550142", service: "iMessage", error: 0, isAssociatedMessage: false }, ...row,
    }));
    await message(100, { isFromMe: false });
    const card = (await call("prepare", { to: conversationId, text })).body as unknown as Prepared & { baseline: { messageId: string; at: number } };
    const ids = { conversationId, draftId: card.draftId };
    const send = async (extra: Record<string, unknown> = {}) =>
      (await call("send", { ...ids, text, baseUpdatedAt: card.updatedAt, clientKey: "k", baseline: card.baseline, ...extra })).body as Record<string, unknown>;
    const status = async (extra: Record<string, unknown> = {}) =>
      ((await call("status", { items: [{ key: "c", ...ids, updatedAt: card.updatedAt, clientKey: "k", baseline: card.baseline, ...extra }] })).body.items as Record<string, unknown>[])[0]!;
    const settle = (clientKey: string, fields: Partial<Doc<"comma_outbox">>, sendState?: "failed" | "notSent") => t.run(async (ctx) => {
      const row = (await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", clientKey)).unique())!;
      await ctx.db.patch(row._id, fields);
      const bubble = await ctx.db.query("comma_messages").withIndex("by_clientKey", (q) => q.eq("clientKey", clientKey)).unique();
      if (!bubble) return;
      if (sendState) await ctx.db.patch(bubble._id, { sendState });
      else if (fields.status === "sent") await ctx.db.delete(bubble._id);
    });
    return { ...base, message, card, ids, send, status, settle };
  }

  test("linked questions see only real external replies in Messages or Slack, even without a draft", async () => {
    const { t, call, conversationId, message, card, outbox } = await drafted();
    await t.run((ctx) => ctx.db.delete(card.draftId));
    const replies = async (since: number) => (await call("replies", { items: [{ conversationId, since }, { conversationId: "unknown", since }] })).body;
    await message(110);
    await message(120, { clientKey: "scheduled-x" });
    await message(130, { clientKey: "t3:comma-draft:1:2" });
    await message(140, { sendState: "sending" });
    await message(150, { retracted: true });
    await message(160, { isGroupEvent: true });
    await message(170, { sendState: "failed" });
    for (let i = 0; i < 25; i++) await message(180 + i, { isFromMe: false });
    expect(await replies(110)).toEqual({ items: [] });
    expect(await replies(100)).toEqual({ items: [{ conversationId, platform: "imessage", at: 110 }] });
    await t.run((ctx) => ctx.db.patch(conversationId, { platform: "slack" }));
    await message(210, { platform: "slack" });
    expect(await replies(110)).toEqual({ items: [{ conversationId, platform: "slack", at: 210 }] });
    await t.run((ctx) => ctx.db.patch(conversationId, { platform: "gmail" }));
    expect(await replies(100)).toEqual({ items: [] });
    expect(await outbox()).toEqual([]);
  });

  test("a card made before this change gets exactly the answers it got before", async () => {
    const { card, send, call, ids, message, settle } = await drafted();
    await message(200);
    expect(card.baseline).toMatchObject({ at: 100 });
    expect(await send({ baseline: undefined })).toEqual({ status: "queued" });
    await settle("k", { status: "failed", error: "refused" }, "failed");
    expect(await send({ baseline: undefined })).toEqual({ status: "queued" });
    expect((await call("update", { ...ids, text: "late" })).body).toEqual({ status: "gone" });
    expect((await call("discard", ids)).body).toEqual({ status: "gone" });
  });

  test("update and discard with baseUpdatedAt refuse to clobber a newer Comma edit or replacement draft", async () => {
    const { t, call, card, ids } = await drafted("Original T3 draft");
    await t.run((ctx) => ctx.db.patch(card.draftId, { text: "Edited in Comma", updatedAt: card.updatedAt + 50, source: "user" }));
    expect((await call("update", { ...ids, text: "Stale T3 overwrite", baseUpdatedAt: card.updatedAt })).body)
      .toEqual({ status: "changed", text: "Edited in Comma", updatedAt: card.updatedAt + 50 });
    expect((await call("discard", { ...ids, baseUpdatedAt: card.updatedAt })).body)
      .toEqual({ status: "changed", text: "Edited in Comma", updatedAt: card.updatedAt + 50 });
    expect((await t.run((ctx) => ctx.db.get(card.draftId)))?.text).toBe("Edited in Comma");
  });

  test("Gmail draft pins prepared recipients even if a third party replies before allowChanged send, and ignores retracted mail", async () => {
    const { t, call, outbox } = await setup();
    const gmailThread = await t.run(async (ctx) => {
      const accountId = await ctx.db.insert("comma_accounts", {
        platform: "gmail", externalId: "milad@example.test", label: "milad@example.test",
        selfHandles: ["milad@example.test"], health: "ok", createdAt: 1,
      });
      const convId = await ctx.db.insert("comma_conversations", {
        platform: "gmail", accountId, conversationKey: "t:multi", kind: "emailThread",
        gmail: { threadId: "multi", subject: "Booking", inInbox: true, bulk: false },
        displayName: "Booking", isGroup: true,
        participants: [{ address: "alice@example.test", name: "Alice" }, { address: "bob@example.test", name: "Bob" }],
        lastMessageAt: 200, isSpam: false, hasGroupPhoto: false, updatedAt: 200,
      });
      await ctx.db.insert("comma_messages", {
        platform: "gmail", accountId, guid: "gm-alice", conversationId: convId, dateCreated: 100,
        isFromMe: false, text: "Can we lock Friday?", edited: false, retracted: false, isGroupEvent: false,
        mentions: [], attachmentGuids: [], sourceVersion: 0,
        gmail: { from: { address: "alice@example.test", name: "Alice" }, to: [{ address: "milad@example.test", name: null }], cc: [], bulk: false },
      });
      await ctx.db.insert("comma_messages", {
        platform: "gmail", accountId, guid: "gm-retracted", conversationId: convId, dateCreated: 200,
        isFromMe: false, text: "Deleted message", edited: false, retracted: true, isGroupEvent: false,
        mentions: [], attachmentGuids: [], sourceVersion: 0,
        gmail: { from: { address: "charlie@example.test", name: "Charlie" }, to: [{ address: "milad@example.test", name: null }], cc: [], bulk: false },
      });
      return { convId, accountId };
    });

    const updatedAt = Date.now();
    const draftId = await t.run((ctx) => ctx.db.insert("comma_drafts", {
      conversationId: gmailThread.convId, text: "Friday works!", updatedAt, source: "agent",
      gmailTarget: { replyToGuid: "gm-alice", to: ["Alice <alice@example.test>"], cc: [] },
    }));
    const prepared = { draftId, updatedAt, baseline: { messageId: "gm-alice", at: 100 } };

    // Bob replies before Milad clicks Send anyway (allowChanged: true).
    await t.run((ctx) => ctx.db.insert("comma_messages", {
      platform: "gmail", accountId: gmailThread.accountId, guid: "gm-bob", conversationId: gmailThread.convId, dateCreated: 300,
      isFromMe: false, text: "Looping in", edited: false, retracted: false, isGroupEvent: false,
      mentions: [], attachmentGuids: [], sourceVersion: 0,
      gmail: { from: { address: "bob@example.test", name: "Bob" }, to: [{ address: "milad@example.test", name: null }], cc: [], bulk: false },
    }));

    const sent = (await call("send", {
      conversationId: gmailThread.convId, draftId: prepared.draftId, text: "Friday works!",
      baseUpdatedAt: prepared.updatedAt, clientKey: "gmail-pin-1", baseline: prepared.baseline, allowChanged: true,
    })).body;
    expect(sent).toEqual({ status: "queued" });
    expect(await outbox()).toMatchObject([{
      conversationId: gmailThread.convId,
      payload: { kind: "send", replyToGuid: "gm-alice", email: { to: ["Alice <alice@example.test>"] } },
    }]);
  });

  test("a send is only sent once the platform took it, and delivered once Messages says so", async () => {
    const { t, send, status, settle, message, call, ids } = await drafted();
    expect(await status()).toMatchObject({ draft: "current", delivery: null, mine: null, theirs: null, direct: true });
    expect(await send()).toEqual({ status: "queued" });
    expect(await status()).toMatchObject({ draft: "gone", delivery: { state: "sending", attempt: 1 }, mine: null });
    expect(await send()).toMatchObject({ status: "existing", delivery: { state: "sending" } });
    await settle("k", { status: "sent", resultGuid: "real" });
    expect(await status()).toMatchObject({ delivery: { state: "sent" } });
    // Its own copy in the conversation is not the user replying, whether or not Messages kept the key.
    const row = await message(300, { guid: "real" });
    expect(await status()).toMatchObject({ delivery: { state: "sent" }, mine: null });
    await t.run((ctx) => ctx.db.patch(row, { dateDelivered: 400 }));
    expect(await status()).toMatchObject({ delivery: { state: "delivered", at: 400 } });
    for (const route of ["update", "discard"]) {
      expect((await call(route, { ...ids, ...(route === "update" ? { text: "late" } : {}), clientKey: "k" })).body).toMatchObject({ status: "existing", delivery: { state: "delivered" } });
    }
  });

  test("a failed send can be tried again once per attempt, with new words, and an uncertain one never", async () => {
    const { t, send, status, settle, outbox, message } = await drafted();
    await send();
    await settle("k", { status: "failed", error: "not sent: nothing picked it up in time" }, "notSent");
    expect(await status()).toMatchObject({ delivery: { state: "failed", attempt: 1, reason: "Nothing picked it up in time" }, mine: null });
    expect(await send()).toMatchObject({ status: "existing", delivery: { state: "failed" } });
    expect(await send({ attempt: 3 })).toMatchObject({ status: "existing" });
    expect(await send({ attempt: 2, text: "See you at 9" })).toEqual({ status: "queued" });
    expect(await send({ attempt: 2, text: "See you at 9" })).toMatchObject({ status: "existing", delivery: { state: "sending", attempt: 2 } });
    expect((await outbox()).map((row) => [row.clientKey, row.payload])).toEqual([
      ["k", { kind: "send", text: "See you at 8" }], ["k:retry:2", { kind: "send", text: "See you at 9" }],
    ]);
    // One bubble: the retry's, in the stranded one's place.
    expect((await t.run((ctx) => ctx.db.query("comma_messages").collect())).filter((row) => row.sendState).map((row) => row.text)).toEqual(["See you at 9"]);
    await settle("k:retry:2", { status: "unknown", error: "timed out" }, "failed");
    expect(await status()).toMatchObject({ delivery: { state: "unknown", attempt: 2 } });
    expect(await send({ attempt: 3 })).toMatchObject({ status: "existing", delivery: { state: "unknown" } });
    expect(await outbox()).toHaveLength(2);
    // Its copy turning up settles it.
    await message(Date.now(), { text: "See you at 9" });
    expect(await status()).toMatchObject({ delivery: { state: "sent" } });
  });

  test("Messages failing a send it had accepted is a failure", async () => {
    const { send, status, settle, message } = await drafted();
    await send();
    await settle("k", { status: "sent", resultGuid: "real" });
    await message(300, { guid: "real", imessage: { chatGuid: "iMessage;-;+14155550142", service: "iMessage", error: 22, isAssociatedMessage: false } });
    expect(await status()).toMatchObject({ delivery: { state: "failed", attempt: 1 }, mine: null });
    expect(await send({ attempt: 2 })).toEqual({ status: "queued" });
  });

  test("an old error code on a text that arrived is not a failure, and T3 can't send it again", async () => {
    const { send, status, settle, message } = await drafted();
    await send();
    await settle("k", { status: "sent", resultGuid: "real" });
    await message(300, { guid: "real", dateDelivered: 400, imessage: { chatGuid: "iMessage;-;+14155550142", service: "iMessage", error: 22, isAssociatedMessage: false } });
    expect(await status()).toMatchObject({ delivery: { state: "delivered", at: 400, attempt: 1 } });
    expect(await send({ attempt: 2 })).toMatchObject({ status: "existing", delivery: { state: "delivered" } });
  });

  test("a send already retried in Comma is not sent again from T3", async () => {
    const { t, send, status, settle, outbox } = await drafted();
    await send();
    await settle("k", { status: "failed", error: "refused" }, "failed");
    await t.run(async (ctx) => {
      const bubble = await ctx.db.query("comma_messages").withIndex("by_clientKey", (q) => q.eq("clientKey", "k")).unique();
      await ctx.db.delete(bubble!._id);
    });
    expect(await status()).toMatchObject({ delivery: { state: "unknown", reason: "Already retried in Comma" } });
    expect(await send({ attempt: 2 })).toMatchObject({ status: "existing", delivery: { state: "unknown" } });
    expect(await outbox()).toHaveLength(1);
  });

  test("only the files that failed go again", async () => {
    const { call, conversationId, store, outbox, t } = await setup();
    const files = await Promise.all(["a", "b"].map(async (name) => ({ storageId: await store(name), filename: `${name}.txt`, mimeType: "text/plain" })));
    const card = (await call("prepare", { to: conversationId, text: "here", attachments: files })).body as unknown as Prepared;
    const args = { conversationId, draftId: card.draftId, text: "here", baseUpdatedAt: card.updatedAt, clientKey: "f", baseline: NONE };
    await call("send", args);
    await t.run(async (ctx) => {
      const [a, b] = await ctx.db.query("comma_outbox").collect();
      await ctx.db.patch(a!._id, { status: "sent" });
      await ctx.db.patch(b!._id, { status: "failed", error: "refused" });
    });
    expect((await call("send", { ...args, attempt: 2 })).body).toEqual({ status: "queued" });
    expect((await outbox()).map((row) => row.clientKey)).toEqual(["f", "f:1", "f:1:retry:2"]);
    expect((await call("send", { ...args, attempt: 2 })).body).toMatchObject({ status: "existing", delivery: { state: "sending", attempt: 2 } });
  });

  test("nothing goes into a conversation that moved on until the card says so", async () => {
    const { send, status, message, drafts, outbox } = await drafted();
    await message(200, { isFromMe: false, sender: { address: "+14155550142", name: "Alex" } });
    expect(await status()).toMatchObject({ draft: "current", mine: null, theirs: { at: 200, senderName: "Alex" } });
    expect(await send()).toEqual({ status: "conversation_changed", by: "them", at: 200, senderName: "Alex" });
    await message(300);
    expect(await status()).toMatchObject({ mine: { at: 300 }, theirs: { at: 200 } });
    expect(await send()).toEqual({ status: "conversation_changed", by: "me", at: 300 });
    expect(await outbox()).toEqual([]);
    expect(await drafts()).toHaveLength(1);
    expect(await send({ allowChanged: true })).toEqual({ status: "queued" });
  });

  test.each<[string, number, Row]>([
    ["an old message that synced late", 50, {}],
    ["a reaction Comma could not fold", 200, { imessage: { chatGuid: "c", service: "iMessage", error: 0, isAssociatedMessage: true } }],
    ["an unsent message", 200, { retracted: true }],
    ["a group event", 200, { isGroupEvent: true }],
    ["a message that failed", 200, { imessage: { chatGuid: "c", service: "iMessage", error: 22, isAssociatedMessage: false } }],
    ["a send stuck in Comma", 200, { sendState: "failed" }],
    ["a scheduled message firing", 200, { clientKey: "scheduled-1" }],
  ])("%s is not a reply", async (_, at, row) => {
    const { send, status, message } = await drafted();
    await message(at, row);
    expect(await status()).toMatchObject({ mine: null, theirs: null });
    expect(await send()).toEqual({ status: "queued" });
  });

  test("the draft going out from Comma's own composer counts as the user's reply at once", async () => {
    const { t, card, status, message } = await drafted();
    await message(200, { sendState: "queued", clientKey: "composer" });
    expect(await status()).toMatchObject({ draft: "current", mine: null });
    await t.run((ctx) => ctx.db.delete(card.draftId));
    expect(await status()).toMatchObject({ draft: "gone", mine: { at: 200 }, delivery: null });
  });

  test("a newer agent draft replaces the card; the user's edit in Comma only marks it edited", async () => {
    const { t, card, status, call, conversationId } = await drafted();
    await t.run((ctx) => ctx.db.patch(card.draftId, { text: "mine", source: "user", updatedAt: card.updatedAt + 5 }));
    expect(await status()).toMatchObject({ draft: "current", edited: true });
    vi.spyOn(Date, "now").mockReturnValue(card.updatedAt + 10);
    await call("prepare", { to: conversationId, text: "another bot's", force: true });
    expect(await status()).toMatchObject({ draft: "replaced", edited: false });
  });

  test("read counts what came in after the draft was written, and a channel is never direct", async () => {
    const { t, card, call, ids, message, conversationId, status } = await drafted();
    await message(card.updatedAt + 1_000, { isFromMe: false });
    const read = (await call("read", { ...ids, updatedAt: card.updatedAt, recipientAddress: "(415) 555-0142" })).body;
    expect(read.baseline).toEqual(card.baseline);
    await t.run((ctx) => ctx.db.patch(conversationId, { kind: "channel" }));
    expect((await status()).direct).toBe(false);
  });

  test("status answers a full batch in order, and one unknown card fails no other", async () => {
    const { call, ids, card } = await drafted();
    const items = Array.from({ length: 200 }, (_, i) => ({ key: String(i), ...ids, ...(i === 7 ? { conversationId: "nope" } : {}), baseline: card.baseline }));
    const { status, body } = await call("status", { items });
    expect(status).toBe(200);
    const answers = body.items as { key: string; draft: string }[];
    expect(answers.map((item) => item.key)).toEqual(items.map((item) => item.key));
    expect(answers.filter((item) => item.draft === "gone").map((item) => item.key)).toEqual(["7"]);
    expect((await call("status", { items: [...items, items[0]] })).status).toBe(400);
    expect((await call("status", {})).status).toBe(400);
  });
});

describe("new-thread iMessage/SMS drafts", () => {
  const NEW_PHONE = "+18055550199";
  const NEW_PHONE_FMT = "(805) 555-0199";

  test("prepare creates an editable new-thread draft for a phone or email with no conversation, shows in listPendingDrafts, and discard leaves no conversation", async () => {
    const { t, call, drafts, outbox } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("comma_accounts", {
        platform: "imessage", externalId: "mini", label: "iMessage", selfHandles: ["+14155550100"], health: "ok", createdAt: 1,
      });
    });

    // Invalid handles fail with HTTP 400 invalid_recipient; Slack/unknown ids stay 404 no_conversation.
    expect(await call("prepare", { to: "123", text: "Hi" })).toEqual({ status: 400, body: { error: "invalid_recipient", detail: "Invalid phone number or email" } });
    expect(await call("prepare", { to: "not-a-handle", text: "Hi" })).toEqual({ status: 400, body: { error: "invalid_recipient", detail: "Invalid phone number or email" } });
    expect(await call("prepare", { to: "+14155550100", text: "Hi" })).toEqual({ status: 400, body: { error: "invalid_recipient", detail: "Cannot draft a new thread to your own handle" } });
    expect(await call("prepare", { to: "C0123456789", text: "Hi" })).toEqual({ status: 404, body: { error: "no_conversation" } });
    expect(await call("prepare", { to: "slack:U0123456789", text: "Hi" })).toEqual({ status: 404, body: { error: "no_conversation" } });

    // Attachments on a brand-new thread return 422.
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob(["hi"], { type: "text/plain" })));
    const withFile = await call("prepare", {
      to: NEW_PHONE, text: "Hi",
      attachments: [{ storageId, filename: "a.txt", mimeType: "text/plain" }],
    });
    expect(withFile.status).toBe(422);
    expect(String(withFile.body.error)).toContain("Attachments require an existing conversation");

    // Unknown number shows the formatted number itself (never an unverified bot-supplied name).
    const preparedRes = await call("prepare", { to: "(805) 555-0199", text: "Want to play UW?", note: "UW-42" });
    expect(preparedRes.status).toBe(200);
    const card = preparedRes.body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; platform: string;
      recipient: { name: string; address: string }; path: string; baseline: { messageId: null; at: number };
      direct: boolean; newConversation: boolean;
    };
    expect(card).toMatchObject({
      conversationId: `new:imessage:${NEW_PHONE}`,
      platform: "imessage",
      recipient: { name: NEW_PHONE_FMT, address: NEW_PHONE_FMT },
      path: `/new-chat?draftId=${card.draftId}`,
      baseline: { messageId: null, at: card.updatedAt },
      direct: true,
      newConversation: true,
    });

    // Cross-bot protection works on pending drafts too.
    expect((await call("prepare", { to: NEW_PHONE, text: "Other bot", note: "PLUTO-9" })).status).toBe(409);

    // Appears in Comma's listPendingDrafts, does NOT create any comma_conversations row, and does not appear in listDrafts.
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: ALLOWED_EMAIL }));
    const asUser = t.withIdentity({ subject: `${userId}|session` });
    const pendingList = await asUser.query(api.comma.queries.listPendingDrafts, {});
    expect(pendingList).toMatchObject([{
      draftId: card.draftId, address: NEW_PHONE, displayName: NEW_PHONE_FMT,
      formattedAddress: NEW_PHONE_FMT, text: "Want to play UW?", source: "agent", note: "UW-42",
    }]);
    expect(await asUser.query(api.comma.queries.listDrafts, {})).toEqual([]);
    const convCountBefore = (await t.run((ctx) => ctx.db.query("comma_conversations").collect())).length;
    expect(convCountBefore).toBe(1); // Only setup()'s fixture conversation.

    // Read validates and update edits in place.
    const readRes = await call("read", { conversationId: card.conversationId, draftId: card.draftId, updatedAt: card.updatedAt, recipientAddress: NEW_PHONE_FMT });
    expect(readRes.status).toBe(200);
    expect(readRes.body).toMatchObject({ conversationId: card.conversationId, newConversation: true, text: "Want to play UW?" });

    const upd = await call("update", { conversationId: card.conversationId, draftId: card.draftId, text: "Edited text", baseUpdatedAt: card.updatedAt });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ status: "saved" });

    // Discard deletes the draft and leaves zero new conversations or outbox rows.
    const disc = await call("discard", { conversationId: card.conversationId, draftId: card.draftId });
    expect(disc).toEqual({ status: 200, body: { status: "discarded" } });
    expect(await drafts()).toEqual([]);
    expect(await outbox()).toEqual([]);
    expect((await t.run((ctx) => ctx.db.query("comma_conversations").collect())).length).toBe(convCountBefore);

    // Email (iMessage Apple ID) also works for new-thread drafts.
    const emailPrep = await call("prepare", { to: "DJ@Example.Test", text: "Apple ID hi" });
    expect(emailPrep.status).toBe(200);
    expect(emailPrep.body).toMatchObject({
      conversationId: "new:imessage:dj@example.test",
      platform: "imessage",
      recipient: { name: "dj@example.test", address: "dj@example.test" },
      newConversation: true,
    });
  });

  test("send queues one createChat with service=auto, retries on failure, never retries unknown, and status reports the created real conversation", async () => {
    const { t, call, outbox } = await setup();
    const card = (await call("prepare", { to: NEW_PHONE, text: "First text" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };

    const sendRes = await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "First text edited",
      baseUpdatedAt: card.updatedAt, clientKey: "new-k1", baseline: card.baseline,
    });
    expect(sendRes).toEqual({ status: 200, body: { status: "queued" } });
    const queuedRows = await outbox();
    expect(queuedRows).toMatchObject([{
      clientKey: "new-k1",
      payload: { kind: "createChat", addresses: [NEW_PHONE], text: "First text edited", service: "auto" },
    }]);
    expect(queuedRows[0]?.conversationId).toBeUndefined();

    // Repeat send with same clientKey is idempotent (never sends twice).
    expect((await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "First text edited",
      baseUpdatedAt: card.updatedAt, clientKey: "new-k1", baseline: card.baseline,
    })).body).toMatchObject({ status: "existing", delivery: { state: "sending", attempt: 1 } });

    // Failed attempt surfaces on status and allows attempt 2 retry with new text.
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "new-k1")).collect();
      await ctx.db.patch(row!._id, { status: "failed", error: "Could not check iMessage availability", updatedAt: 500 });
    });
    const stFailed = (await call("status", { items: [{ key: "1", conversationId: card.conversationId, draftId: card.draftId, updatedAt: card.updatedAt, clientKey: "new-k1", baseline: card.baseline }] })).body;
    expect(stFailed.items).toMatchObject([{
      key: "1", draft: "gone", direct: true,
      delivery: { state: "failed", attempt: 1, reason: "Could not check iMessage availability" },
    }]);

    expect((await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "Retried text",
      baseUpdatedAt: card.updatedAt, clientKey: "new-k1", baseline: card.baseline, attempt: 2,
    })).body).toEqual({ status: "queued" });

    // Once createChat completes and returns conversationId, status reports promotion + delivered.
    const realId = await t.run(async (ctx) => {
      const createdConvId = await ctx.db.insert("comma_conversations", {
        platform: "imessage", conversationKey: `dm:${NEW_PHONE}`, primaryChatGuid: `SMS;-;${NEW_PHONE}`,
        chatGuids: [`SMS;-;${NEW_PHONE}`], displayName: "DJ Nozu", isGroup: false,
        participants: [{ address: NEW_PHONE, name: "DJ Nozu" }], lastMessageAt: 700,
        isSpam: false, hasGroupPhoto: false, updatedAt: 700,
      });
      await ctx.db.insert("comma_messages", {
        platform: "imessage", guid: "bb-msg-1", conversationId: createdConvId, dateCreated: 700, dateDelivered: 750,
        isFromMe: true, text: "Retried text", edited: false, retracted: false, isGroupEvent: false,
        mentions: [], attachmentGuids: [], sourceVersion: 0,
        imessage: { chatGuid: `SMS;-;${NEW_PHONE}`, service: "SMS", error: 0, isAssociatedMessage: false },
      });
      const retryRow = await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "new-k1:retry:2")).unique();
      await ctx.db.patch(retryRow!._id, {
        status: "sent", resultGuid: "bb-msg-1", updatedAt: 700,
        result: {
          kind: "createChat", conversationId: createdConvId, chatGuid: `SMS;-;${NEW_PHONE}`, service: "SMS",
          isGroup: false, participants: [NEW_PHONE],
          message: {
            guid: "bb-msg-1", chatGuid: `SMS;-;${NEW_PHONE}`, text: "Retried text",
            dateCreated: 700, dateRead: null, dateDelivered: 750,
            isFromMe: true, sender: null, service: "SMS", error: 0, edited: false, retracted: false,
            special: null, sendEffect: null, replyToGuid: null, replyToPreview: null, replyToFromMe: null,
            isGroupEvent: false, attachments: [], reactions: [],
          },
        },
      });
      return createdConvId;
    });

    const stSent = (await call("status", { items: [{ key: "1", conversationId: card.conversationId, draftId: card.draftId, updatedAt: card.updatedAt, clientKey: "new-k1", baseline: card.baseline }] })).body;
    expect(stSent.items).toMatchObject([{
      key: "1", draft: "gone", direct: true,
      conversationId: realId, path: `/c/${realId}`, newConversation: false,
      delivery: { state: "delivered", at: 750, attempt: 2 },
    }]);

    // An unknown createChat never retries (never sends twice).
    const card2 = (await call("prepare", { to: "+18055550188", text: "Once only" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };
    await call("send", {
      conversationId: card2.conversationId, draftId: card2.draftId, text: "Once only",
      baseUpdatedAt: card2.updatedAt, clientKey: "new-unk", baseline: card2.baseline,
    });
    await t.run(async (ctx) => {
      const row = await ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "new-unk")).unique();
      await ctx.db.patch(row!._id, { status: "unknown", error: "bridge lost", updatedAt: 900 });
    });
    expect((await call("send", {
      conversationId: card2.conversationId, draftId: card2.draftId, text: "Once only",
      baseUpdatedAt: card2.updatedAt, clientKey: "new-unk", baseline: card2.baseline, attempt: 2,
    })).body).toMatchObject({ status: "existing", delivery: { state: "unknown", attempt: 1 } });
  });

  test("if a real thread appears before Send, upsertConversations promotes the pending draft onto it and send uses normal send instead of createChat", async () => {
    const { t, call, outbox } = await setup();
    const card = (await call("prepare", { to: NEW_PHONE, text: "Draft before chat" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };

    // Real DM arrives via upsertConversations before the user presses Send.
    const resolved = await t.mutation(internal.comma.internal.upsertConversations, {
      conversations: [{
        conversationKey: `dm:${NEW_PHONE}`,
        chats: [{ chatGuid: `iMessage;-;${NEW_PHONE}`, lastMessageAt: card.updatedAt + 100 }],
        displayName: "DJ Nozu",
        isGroup: false,
        participants: [{ address: NEW_PHONE, name: "DJ Nozu" }],
        lastMessageAt: card.updatedAt + 100,
        isSpam: false,
        hasGroupPhoto: false,
      }],
    });
    const realId = resolved[`iMessage;-;${NEW_PHONE}`]!;

    // Pending draft was promoted in place onto realId!
    const draftRow = await t.run((ctx) => ctx.db.get(card.draftId));
    expect(draftRow).toMatchObject({ conversationId: realId, promotedFrom: card.conversationId });
    expect(draftRow?.pendingTarget).toBeUndefined();

    // Inbound message from DJ Nozu lands after baseline.
    await t.run((ctx) => ctx.db.insert("comma_messages", {
      platform: "imessage", guid: "their-first", conversationId: realId, dateCreated: card.updatedAt + 100,
      isFromMe: false, text: "Hey there!", sender: { address: NEW_PHONE, name: "DJ Nozu" },
      edited: false, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0,
      imessage: { chatGuid: `iMessage;-;${NEW_PHONE}`, service: "iMessage", error: 0, isAssociatedMessage: false },
    }));

    // status with the old synthetic conversationId reports promotion + their new message.
    const st = (await call("status", { items: [{ key: "p", conversationId: card.conversationId, draftId: card.draftId, updatedAt: card.updatedAt, baseline: card.baseline }] })).body;
    expect(st.items).toMatchObject([{
      key: "p", draft: "current", edited: false, direct: true,
      conversationId: realId, path: `/c/${realId}`, newConversation: false,
      theirs: { at: card.updatedAt + 100 },
    }]);

    // update using old synthetic conversationId still works and returns promotion info.
    const upd = await call("update", { conversationId: card.conversationId, draftId: card.draftId, text: "Updated after arrival", baseUpdatedAt: card.updatedAt });
    expect(upd.body).toMatchObject({ status: "saved", conversationId: realId, path: `/c/${realId}`, newConversation: false });
    const nextUpdatedAt = (upd.body as unknown as { updatedAt: number }).updatedAt;

    // send without allowChanged stops on conversation_changed (since DJ Nozu wrote first).
    const blocked = await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "Updated after arrival",
      baseUpdatedAt: nextUpdatedAt, clientKey: "prom-k1", baseline: card.baseline,
    });
    expect(blocked.body).toMatchObject({ status: "conversation_changed", by: "them", conversationId: realId, newConversation: false });
    expect(await outbox()).toEqual([]);

    // send with allowChanged sends through the existing real conversation via normal send (NOT createChat).
    const sent = await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "Updated after arrival",
      baseUpdatedAt: nextUpdatedAt, clientKey: "prom-k1", baseline: card.baseline, allowChanged: true,
    });
    expect(sent.body).toMatchObject({ status: "queued", conversationId: realId, path: `/c/${realId}`, newConversation: false });
    expect(await outbox()).toMatchObject([{
      clientKey: "prom-k1",
      conversationId: realId,
      payload: { kind: "send", text: "Updated after arrival" },
    }]);
  });

  test("a chat that turns up before Send with only older messages still stops on the first Send", async () => {
    const { t, call, outbox } = await setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(5000);
    const card = (await call("prepare", { to: NEW_PHONE, text: "Hey, free this weekend?" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };
    expect(card.updatedAt).toBe(5000);

    // An older thread appears whose last message predates the draft (at t=1000 < 5000).
    const resolved = await t.mutation(internal.comma.internal.upsertConversations, {
      platform: "imessage",
      conversations: [{
        conversationKey: `dm:${NEW_PHONE}`,
        chats: [{ chatGuid: `iMessage;-;${NEW_PHONE}`, lastMessageAt: 1000 }],
        displayName: "DJ Nozu", isGroup: false,
        participants: [{ address: NEW_PHONE, name: "DJ Nozu" }],
        lastMessageAt: 1000, isSpam: false, hasGroupPhoto: false,
      }],
    });
    const realId = resolved[`iMessage;-;${NEW_PHONE}`]!;
    await t.run((ctx) => ctx.db.insert("comma_messages", {
      platform: "imessage", guid: "old-stop-msg", conversationId: realId, dateCreated: 1000,
      isFromMe: false, text: "Please do not text me again", sender: { address: NEW_PHONE, name: "DJ Nozu" },
      edited: false, retracted: false, isGroupEvent: false, mentions: [], attachmentGuids: [], sourceVersion: 0,
      imessage: { chatGuid: `iMessage;-;${NEW_PHONE}`, service: "iMessage", error: 0, isAssociatedMessage: false },
    }));

    // First Send using synthetic conversationId MUST stop with conversation_changed even though 1000 < 5000.
    const blocked1 = await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "Hey, free this weekend?",
      baseUpdatedAt: card.updatedAt, clientKey: "old-k1", baseline: card.baseline,
    });
    expect(blocked1.body).toMatchObject({
      status: "conversation_changed", by: "them", at: 1000, senderName: "DJ Nozu",
      conversationId: realId, path: `/c/${realId}`, newConversation: false,
    });
    expect(await outbox()).toEqual([]);

    // Even if status already promoted the card's conversationId to realId, first Send without allowChanged still stops!
    const blocked2 = await call("send", {
      conversationId: realId, draftId: card.draftId, text: "Hey, free this weekend?",
      baseUpdatedAt: card.updatedAt, clientKey: "old-k1", baseline: card.baseline,
    });
    expect(blocked2.body).toMatchObject({
      status: "conversation_changed", by: "them", at: 1000, senderName: "DJ Nozu",
    });
    expect(await outbox()).toEqual([]);

    // Explicit allowChanged sends once into the existing real conversation.
    clock.mockReturnValue(6000);
    const sent = await call("send", {
      conversationId: realId, draftId: card.draftId, text: "Hey, free this weekend?",
      baseUpdatedAt: card.updatedAt, clientKey: "old-k1", baseline: card.baseline, allowChanged: true,
    });
    expect(sent.body).toMatchObject({ status: "queued" });
    expect(await outbox()).toMatchObject([{ clientKey: "old-k1", conversationId: realId, payload: { kind: "send" } }]);
  });

  test("blocks double sends across Comma and T3, blocks fresh drafts while in-flight or unknown, and reports Comma sends as mine instead of discarded", async () => {
    const { t, call, outbox } = await setup();
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: ALLOWED_EMAIL }));
    const asUser = t.withIdentity({ subject: `${userId}|session` });
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);

    const card = (await call("prepare", { to: NEW_PHONE, text: "Original text" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };

    // User edits in Comma and presses Send within <350ms (before debounce), passing pendingDraftId with the new text.
    clock.mockReturnValue(2100);
    await asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "comma-fast-send",
      pendingDraftId: card.draftId,
      payload: { kind: "createChat", addresses: [NEW_PHONE], text: "Quickly edited in Comma", service: "auto" },
    });

    // While in flight: T3 cannot send a second createChat (even with updated baseUpdatedAt) AND cannot prepare a fresh draft.
    const t3Blocked = await call("send", {
      conversationId: card.conversationId, draftId: card.draftId, text: "Quickly edited in Comma",
      baseUpdatedAt: 2100, clientKey: "t3-k1", baseline: card.baseline,
    });
    expect(t3Blocked.status).toBe(422);
    expect(String(t3Blocked.body.error)).toContain("already being sent");

    const freshBlocked = await call("prepare", { to: NEW_PHONE, text: "Fresh draft", force: true });
    expect(freshBlocked.status).toBe(422);
    expect(String(freshBlocked.body.error)).toContain("already being sent");

    // Only one createChat is in the outbox.
    expect(await outbox()).toHaveLength(1);

    // If Comma's createChat completes as sent, the draft is deleted by id and T3 status reports mine (NOT discarded!).
    await t.mutation(internal.comma.outbox.claimOutbox, { now: 2200, leaseMs: 10_000, limit: 10, lane: "imessage" });
    const row = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "comma-fast-send")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "comma-fast-send", claimToken: row.claimToken!, status: "sent",
    });
    expect(await t.run((ctx) => ctx.db.get(card.draftId))).toBeNull();

    const stSent = (await call("status", { items: [{ key: "s1", conversationId: card.conversationId, draftId: card.draftId, updatedAt: card.updatedAt, clientKey: "t3-k1", baseline: card.baseline }] })).body;
    expect(stSent.items).toMatchObject([{ key: "s1", draft: "gone", mine: { at: 2100 } }]);

    // Separate handle: an unknown createChat from Comma KEEPS the draft intact, surfaces unknownSend in getPendingDraft
    // and delivery.state = "unknown" in T3 status, blocks fresh prepare, and unblocks when confirmed "It was not sent"
    // from either Comma (markCreateChatNotSent) or T3 (POST /comma/t3-drafts/not-sent or discard with notSent: true).
    const OTHER_PHONE = "+18055550166";
    clock.mockReturnValue(3000);
    const card2 = (await call("prepare", { to: OTHER_PHONE, text: "Uncertain send" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };
    clock.mockReturnValue(3100);
    await asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "comma-unk-send",
      pendingDraftId: card2.draftId,
      payload: { kind: "createChat", addresses: [OTHER_PHONE], text: "Uncertain send", service: "auto" },
    });
    await t.mutation(internal.comma.outbox.claimOutbox, { now: 3200, leaseMs: 10_000, limit: 10, lane: "imessage" });
    const unkRow = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "comma-unk-send")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "comma-unk-send", claimToken: unkRow.claimToken!, status: "unknown", error: "bridge dropped",
    });

    // Draft is NOT deleted on unknown; Comma's getPendingDraft exposes unknownSend and T3 status reports delivery unknown (not discarded).
    expect(await asUser.query(api.comma.queries.getPendingDraft, { draftId: card2.draftId })).toMatchObject({
      draftId: card2.draftId, text: "Uncertain send", unknownSend: { clientKey: "comma-unk-send", error: "bridge dropped" },
    });
    const stUnk = (await call("status", { items: [{ key: "s2", conversationId: card2.conversationId, draftId: card2.draftId, updatedAt: card2.updatedAt, baseline: card2.baseline }] })).body;
    expect(stUnk.items).toMatchObject([{ key: "s2", draft: "current", delivery: { state: "unknown", reason: "bridge dropped" }, mine: null }]);
    const afterUnk = await call("prepare", { to: OTHER_PHONE, text: "Fresh after unknown" });
    expect(afterUnk.status).toBe(422);
    expect(String(afterUnk.body.error)).toContain("may have already gone out");

    // Comma's "It was not sent" refuses during the 3.5-minute check window, then ends the block while keeping the draft text intact.
    clock.mockReturnValue(3200 + 5_000);
    await expect(asUser.mutation(api.comma.drafts.markCreateChatNotSent, { address: OTHER_PHONE })).rejects.toThrow(STILL_CHECKING);
    clock.mockReturnValue(3200 + 4 * 60_000);
    expect(await asUser.mutation(api.comma.drafts.markCreateChatNotSent, { address: OTHER_PHONE })).toBe(1);
    const afterClear = await asUser.query(api.comma.queries.getPendingDraft, { draftId: card2.draftId });
    expect(afterClear).toMatchObject({ draftId: card2.draftId, text: "Uncertain send" });
    expect((afterClear as { unknownSend?: unknown })?.unknownSend).toBeUndefined();
    expect((await call("prepare", { to: OTHER_PHONE, text: "Re-prepared after not-sent", force: true })).status).toBe(200);

    // T3 route POST /comma/t3-drafts/release:
    // 1) Never touches a pending or claimed send;
    // 2) Refuses during the 3.5-minute check window (STILL_CHECKING), then flips unknown to failed ("Marked as not sent");
    // 3) If the message turns up in Messages AFTER release, status reports sent/delivered again and Try again refuses to double-send!
    const THIRD_PHONE = "+18055550155";
    const card3 = (await call("prepare", { to: THIRD_PHONE, text: "Week-old uncertain" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };
    await call("send", {
      conversationId: card3.conversationId, draftId: card3.draftId, text: "Week-old uncertain",
      baseUpdatedAt: card3.updatedAt, clientKey: "t3-unk-1", baseline: card3.baseline,
    });
    // While pending: release does nothing and returns existing sending state.
    expect(await call("release", { conversationId: card3.conversationId, draftId: card3.draftId, clientKey: "t3-unk-1" }))
      .toMatchObject({ status: 200, body: { status: "existing", delivery: { state: "sending", attempt: 1 } } });

    const t3Start = 3200 + 4 * 60_000 + 1000;
    clock.mockReturnValue(t3Start);
    await t.mutation(internal.comma.outbox.claimOutbox, { now: t3Start, leaseMs: 10_000, limit: 10, lane: "imessage" });
    // While claimed (running): release still does nothing!
    expect(await call("release", { conversationId: card3.conversationId, draftId: card3.draftId, clientKey: "t3-unk-1" }))
      .toMatchObject({ status: 200, body: { status: "existing", delivery: { state: "sending", attempt: 1 } } });

    const t3Unk = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "t3-unk-1")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "t3-unk-1", claimToken: t3Unk.claimToken!, status: "unknown", error: "lost answer",
    });
    expect((await call("prepare", { to: THIRD_PHONE, text: "Blocked a week later" })).status).toBe(422);

    // Too early (5 seconds after unknown): release refuses with STILL_CHECKING.
    clock.mockReturnValue(t3Start + 5_000);
    const earlyRelease = await call("release", { conversationId: card3.conversationId, draftId: card3.draftId, clientKey: "t3-unk-1" });
    expect(earlyRelease.status).toBe(422);
    expect(String(earlyRelease.body.error)).toContain(STILL_CHECKING);

    // After the 3.5-minute check window: release marks that exact send failed ("Marked as not sent"), lifting the block.
    clock.mockReturnValue(t3Start + 4 * 60_000);
    const released = await call("release", { conversationId: card3.conversationId, draftId: card3.draftId, clientKey: "t3-unk-1" });
    expect(released).toMatchObject({
      status: 200,
      body: { status: "released", delivery: { state: "failed", attempt: 1, reason: "Marked as not sent" } },
    });
    expect((await call("status", { items: [{ key: "r1", conversationId: card3.conversationId, draftId: card3.draftId, updatedAt: card3.updatedAt, clientKey: "t3-unk-1", baseline: card3.baseline }] })).body.items)
      .toMatchObject([{ key: "r1", delivery: { state: "failed", attempt: 1, reason: "Marked as not sent" } }]);

    // If the message turns up in Messages AFTER release (with no clientKey!), status counts it as sent/delivered again
    // and Try again (attempt: 2) refuses to send a second copy!
    const lateArrivedAt = t3Start + 4 * 60_000 + 100;
    const lateConvId = await t.run(async (ctx) => {
      const convId = await ctx.db.insert("comma_conversations", {
        platform: "imessage", conversationKey: `dm:${THIRD_PHONE}`, primaryChatGuid: `iMessage;-;${THIRD_PHONE}`,
        chatGuids: [`iMessage;-;${THIRD_PHONE}`], displayName: THIRD_PHONE, isGroup: false,
        participants: [{ address: THIRD_PHONE, name: null }], lastMessageAt: lateArrivedAt, isSpam: false, hasGroupPhoto: false, updatedAt: lateArrivedAt,
      });
      await ctx.db.insert("comma_messages", {
        platform: "imessage", guid: "late-twin-msg", conversationId: convId, dateCreated: lateArrivedAt, dateDelivered: lateArrivedAt + 50,
        isFromMe: true, text: "Week-old uncertain", edited: false, retracted: false, isGroupEvent: false,
        mentions: [], attachmentGuids: [], sourceVersion: 0,
        imessage: { chatGuid: `iMessage;-;${THIRD_PHONE}`, service: "iMessage", error: 0, isAssociatedMessage: false },
      });
      return convId;
    });
    expect((await call("status", { items: [{ key: "r2", conversationId: card3.conversationId, draftId: card3.draftId, updatedAt: card3.updatedAt, clientKey: "t3-unk-1", baseline: card3.baseline }] })).body.items)
      .toMatchObject([{ key: "r2", conversationId: lateConvId, newConversation: false, delivery: { state: "delivered", at: lateArrivedAt + 50, attempt: 1 } }]);
    const noDoubleSend = await call("send", {
      conversationId: card3.conversationId, draftId: card3.draftId, text: "Week-old uncertain",
      baseUpdatedAt: card3.updatedAt, clientKey: "t3-unk-1", baseline: card3.baseline, attempt: 2,
    });
    expect(noDoubleSend.body).toMatchObject({ status: "existing", delivery: { state: "delivered", at: lateArrivedAt + 50, attempt: 1 } });

    // On a fourth handle where the message truly never arrived, release after 3.5 minutes allows both Try again (attempt: 2) and fresh prepare.
    const FOURTH_PHONE = "+18055550144";
    const t4Start = t3Start + 5 * 60_000;
    clock.mockReturnValue(t4Start);
    const card4 = (await call("prepare", { to: FOURTH_PHONE, text: "Truly not sent" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: null; at: number };
    };
    await call("send", {
      conversationId: card4.conversationId, draftId: card4.draftId, text: "Truly not sent",
      baseUpdatedAt: card4.updatedAt, clientKey: "t3-unk-2", baseline: card4.baseline,
    });
    await t.mutation(internal.comma.outbox.claimOutbox, { now: t4Start, leaseMs: 10_000, limit: 10, lane: "imessage" });
    const t3Unk2 = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "t3-unk-2")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "t3-unk-2", claimToken: t3Unk2.claimToken!, status: "unknown", error: "lost answer",
    });
    clock.mockReturnValue(t4Start + 4 * 60_000);
    expect((await call("release", { conversationId: card4.conversationId, draftId: card4.draftId, clientKey: "t3-unk-2" })).body)
      .toMatchObject({ status: "released", delivery: { state: "failed", attempt: 1, reason: "Marked as not sent" } });
    expect((await call("send", {
      conversationId: card4.conversationId, draftId: card4.draftId, text: "Retried after release",
      baseUpdatedAt: card4.updatedAt, clientKey: "t3-unk-2", baseline: card4.baseline, attempt: 2,
    })).body).toEqual({ status: "queued" });
  });

  test("Comma screen refuses retry after It was not sent when the first message arrives, and a failed manual retry does not clear an unknown createChat", async () => {
    const { t, call } = await setup();
    const userId = await t.run((ctx) => ctx.db.insert("users", { email: ALLOWED_EMAIL }));
    const asUser = t.withIdentity({ subject: `${userId}|session` });
    const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);

    // Case 2: Comma sends a pending draft -> unknown -> user waits 4m and marks "It was not sent" ->
    // the original message arrives in Messages after all -> Comma's own Send refuses with ALREADY_SENT.
    const ARRIVED_PHONE = "+18055550133";
    const card = (await call("prepare", { to: ARRIVED_PHONE, text: "Check in at seven" })).body as unknown as {
      conversationId: string; draftId: Id<"comma_drafts">; updatedAt: number;
    };
    await asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "comma-arrived-1",
      pendingDraftId: card.draftId,
      payload: { kind: "createChat", addresses: [ARRIVED_PHONE], text: "Check in at seven", service: "auto" },
    });
    await t.mutation(internal.comma.outbox.claimOutbox, { now: 10_100, leaseMs: 10_000, limit: 10, lane: "imessage" });
    const firstRow = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "comma-arrived-1")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "comma-arrived-1", claimToken: firstRow.claimToken!, status: "unknown", error: "timed out",
    });

    clock.mockReturnValue(10_100 + 4 * 60_000);
    expect(await asUser.mutation(api.comma.drafts.markCreateChatNotSent, { address: ARRIVED_PHONE })).toBe(1);

    // Now the first message arrives in Messages after release.
    const arrivedAt = 10_100 + 4 * 60_000 + 100;
    await t.run(async (ctx) => {
      const convId = await ctx.db.insert("comma_conversations", {
        platform: "imessage", conversationKey: `dm:${ARRIVED_PHONE}`, primaryChatGuid: `iMessage;-;${ARRIVED_PHONE}`,
        chatGuids: [`iMessage;-;${ARRIVED_PHONE}`], displayName: ARRIVED_PHONE, isGroup: false,
        participants: [{ address: ARRIVED_PHONE, name: null }], lastMessageAt: arrivedAt, isSpam: false, hasGroupPhoto: false, updatedAt: arrivedAt,
      });
      await ctx.db.insert("comma_messages", {
        platform: "imessage", guid: "late-comma-twin", conversationId: convId, dateCreated: arrivedAt,
        isFromMe: true, text: "Check in at seven", edited: false, retracted: false, isGroupEvent: false,
        mentions: [], attachmentGuids: [], sourceVersion: 0,
        imessage: { chatGuid: `iMessage;-;${ARRIVED_PHONE}`, service: "iMessage", error: 0, isAssociatedMessage: false },
      });
    });

    // Comma's own Send refuses both identical text and edited text once the original message arrived.
    await expect(asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "comma-arrived-2",
      pendingDraftId: card.draftId,
      payload: { kind: "createChat", addresses: [ARRIVED_PHONE], text: "Check in at seven", service: "auto" },
    })).rejects.toThrow(ALREADY_SENT);
    await expect(asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "comma-arrived-3",
      pendingDraftId: card.draftId,
      payload: { kind: "createChat", addresses: [ARRIVED_PHONE], text: "Check in at eight", service: "auto" },
    })).rejects.toThrow(ALREADY_SENT);

    // Case 3: A manual createChat goes unknown, is retried manually after 4 minutes (setting retriedAs),
    // and that second try FAILS. The first unknown send may still have gone out, so T3 prepare stays blocked.
    const MANUAL_PHONE = "+18055550122";
    const tManual = 10_100 + 10 * 60_000;
    clock.mockReturnValue(tManual);
    await asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "manual-unk-1",
      payload: { kind: "createChat", addresses: [MANUAL_PHONE], text: "Soundcheck at four" },
    });
    await t.mutation(internal.comma.outbox.claimOutbox, { now: tManual, leaseMs: 10_000, limit: 10, lane: "imessage" });
    const m1 = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "manual-unk-1")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "manual-unk-1", claimToken: m1.claimToken!, status: "unknown", error: "timed out",
    });

    clock.mockReturnValue(tManual + 4 * 60_000);
    await asUser.mutation(api.comma.outbox.enqueue, {
      clientKey: "manual-unk-2",
      payload: { kind: "createChat", addresses: [MANUAL_PHONE], text: "Soundcheck at four" },
    });
    await t.mutation(internal.comma.outbox.claimOutbox, { now: tManual + 4 * 60_000, leaseMs: 10_000, limit: 10, lane: "imessage" });
    const m2 = (await t.run((ctx) => ctx.db.query("comma_outbox").withIndex("by_clientKey", (q) => q.eq("clientKey", "manual-unk-2")).unique()))!;
    await t.mutation(internal.comma.outbox.completeOutbox, {
      clientKey: "manual-unk-2", claimToken: m2.claimToken!, status: "failed", error: "iMessage check failed",
    });

    // T3 prepare is still refused because manual-unk-1 remains uncertain after manual-unk-2 failed.
    const blockedAfterFailedRetry = await call("prepare", { to: MANUAL_PHONE, text: "New draft" });
    expect(blockedAfterFailedRetry.status).toBe(422);
    expect(String(blockedAfterFailedRetry.body.error)).toContain("may have already gone out");
  });

  test("bot rewrite of a promoted draft clears promotedFrom, and 011-prefixed international numbers normalize consistently everywhere", async () => {
    const { t, call, outbox } = await setup();
    const res = await call("prepare", { to: "011 44 20 7946 0958", text: "Hello London" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      conversationId: "new:imessage:+442079460958",
      recipient: { name: "+44 20 7946 0958", address: "+44 20 7946 0958" },
      newConversation: true,
    });
    // Shared normalizePhone also treats 011 44... as +44... so Comma's own screen matches the same handle.
    expect(normalizePhone("011 44 20 7946 0958")).toBe("+442079460958");
    // Same number written with +44 updates the exact same pending draft (not a duplicate).
    const same = await call("prepare", { to: "+44 20 7946 0958", text: "Hello London v2" });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({
      conversationId: "new:imessage:+442079460958",
      draftId: res.body.draftId,
    });

    // When a real conversation arrives and a bot rewrites the draft on it, promotedFrom is cleared so Send goes straight out.
    const resolved = await t.mutation(internal.comma.internal.upsertConversations, {
      platform: "imessage",
      conversations: [{
        conversationKey: "dm:+442079460958",
        chats: [{ chatGuid: "iMessage;-;+442079460958", lastMessageAt: 100 }],
        displayName: "London Promoter", isGroup: false,
        participants: [{ address: "+442079460958", name: "London Promoter" }],
        lastMessageAt: 100, isSpam: false, hasGroupPhoto: false,
      }],
    });
    const realId = resolved["iMessage;-;+442079460958"]!;
    const rewritten = (await call("prepare", { to: realId, text: "Rewritten after seeing chat", force: true })).body as unknown as {
      draftId: Id<"comma_drafts">; updatedAt: number; baseline: { messageId: string | null; at: number | null };
    };
    expect((await t.run((ctx) => ctx.db.get(rewritten.draftId)))?.promotedFrom).toBeUndefined();
    const sent = await call("send", {
      conversationId: realId, draftId: rewritten.draftId, text: "Rewritten after seeing chat",
      baseUpdatedAt: rewritten.updatedAt, clientKey: "rewritten-k1", baseline: rewritten.baseline,
    });
    expect(sent.body).toEqual({ status: "queued" });
    expect(await outbox()).toMatchObject([{ clientKey: "rewritten-k1", conversationId: realId, payload: { kind: "send" } }]);
  });
});
