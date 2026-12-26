/** Which photos the copy says are gone, for each way a message or an attachment can change, and what the list shows then. */
import { expect, test } from "bun:test";
import { SHARDS } from "../../../../../convex/comma/followed";
import { createDeviceCopy } from "./index";
import type { DeviceServer, DeviceStorage } from "./port";

type Change = { table: string; id: string; row: Record<string, unknown> | null };
const message = (id: string, guid: string, rest = {}) => ({ _id: id, _creationTime: 1, conversationId: "c1", platform: "imessage", accountId: "a", guid, text: "", dateCreated: 1, isFromMe: false, retracted: false, ...rest });
const photo = (id: string, guid: string, messageGuid: string) => ({ _id: id, _creationTime: 1, conversationId: "c1", platform: "imessage", accountId: "a", guid, messageGuid, mimeType: "image/jpeg" });

function memory(): DeviceStorage {
  const held = new Map<string, Uint8Array>();
  return {
    get: async (store, key) => held.get(`${store}/${key}`) ?? null,
    entries: async (store) => [...held].filter(([key]) => key.startsWith(`${store}/`)).map(([key, value]) => [key.slice(store.length + 1), value]),
    commit: async (writes) => { for (const { store, key, value } of writes) if (value) held.set(`${store}/${key}`, value); else held.delete(`${store}/${key}`); return true; },
    clear: async () => { held.clear(); },
    tellOthers: () => undefined,
    onOthers: () => () => undefined,
  };
}

/** A copy that has filled from `server`. What it says is gone ends up in `said`. */
async function open(server: Pick<DeviceServer, "query" | "watch">, said: string[]) {
  const copy = createDeviceCopy({
    server: { ...server, mutate: async () => null, connected: () => true, onConnection: () => () => undefined },
    storage: memory(), cipher: { seal: async (bytes) => bytes, open: async (bytes) => bytes }, now: Date.now,
    after: (ms, run) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); },
    photosGone: (guids) => { said.push(...guids); },
  });
  await copy.start();
  await copy.idle();
  return copy;
}

/** Fills with two messages under one guid and one of its own, a photo each, applies `changes`, and says what was reported. */
async function goneAfter(changes: Change[]): Promise<string[]> {
  const rows: Record<string, unknown[]> = {
    comma_messages: [message("m1", "g1"), message("m2", "shared"), message("m3", "shared", { conversationId: "c2" })],
    comma_attachments: [photo("a1", "photo-1", "g1"), photo("a2", "photo-2", "shared")],
  };
  let place = 0;
  let tell = () => {};
  const follow = (args: Record<string, unknown>) => ({ version: 1, place: Array<number>(SHARDS).fill(place), urls: {}, more: false, refill: false, rows: place > ((args.after as number[] | undefined)?.[0] ?? place) ? changes : [] });
  const said: string[] = [];
  const copy = await open({
    query: async (name, args) => name === "comma/copy:fill" ? { rows: rows[args.table as string] ?? [], urls: {}, cursor: "", done: true } : follow(args),
    watch: (_name, args, onValue) => { tell = () => onValue(follow(args)); tell(); return () => undefined; },
  }, said);
  expect(said).toEqual([]);
  place = 1;
  tell();
  await copy.idle();
  copy.stop();
  return said;
}

test("a photo goes with its message, and stays while anything still shows it", async () => {
  const deleted = (table: string, id: string): Change => ({ table, id, row: null });
  const put = (table: string, row: { _id: string }): Change => ({ table, id: row._id, row });
  expect(await goneAfter([deleted("comma_messages", "m1")])).toEqual(["photo-1"]);
  expect(await goneAfter([put("comma_messages", message("m1", "g1", { retracted: true })), put("comma_attachments", photo("a1", "photo-1", "g1"))])).toEqual(["photo-1"]);
  expect(await goneAfter([deleted("comma_attachments", "a1")])).toEqual(["photo-1"]);
  expect(await goneAfter([put("comma_messages", message("m1", "g1", { text: "edited" }))])).toEqual([]);
  expect(await goneAfter([deleted("comma_attachments", "a1"), put("comma_attachments", photo("a9", "photo-1", "g1"))])).toEqual([]);
  expect(await goneAfter([deleted("comma_messages", "m2")])).toEqual([]);
  expect(await goneAfter([deleted("comma_messages", "m2"), deleted("comma_messages", "m3")])).toEqual(["photo-2"]);
});

test("the list shows a photo's new address, or none, also when it came with a deleted message", async () => {
  const ADDRESS = "+16195550101";
  const person = (rest: Record<string, unknown>) => ({ _id: "nina", _creationTime: 1, name: "Nina", ...rest });
  const conversation = (id: string, rest: Record<string, unknown>) => ({
    _id: id, _creationTime: 1, platform: "imessage", accountId: "a", conversationKey: id, chatGuids: [id], displayName: null, participants: [{ address: ADDRESS }],
    lastMessageAt: 2, lastMessage: { guid: `last-${id}`, text: "hi", dateCreated: 2, isFromMe: true, hasAttachments: false }, isSpam: false, hasGroupPhoto: false, updatedAt: 1, ...rest,
  });
  const group = (rest: Record<string, unknown>) => conversation("c2", { kind: "group", isGroup: true, hasGroupPhoto: true, ...rest });
  const tables: Record<string, Map<string, { _id: string }>> = {};
  const urls: Record<string, string> = { face: "face-1", picture: "picture-1", thumb: "thumb-1" };
  const put = (table: string, row: { _id: string }): Change => ({ table, id: row._id, row });
  const store = ({ table, id, row }: Change) => { const rows = tables[table] ??= new Map(); if (row) rows.set(id, row as { _id: string }); else rows.delete(id); };
  for (const change of [
    put("people", person({ photoStorageId: "face" })),
    put("identities", { _id: "i1", _creationTime: 1, normalized: ADDRESS, person_id: "nina", source: "manual" } as { _id: string }),
    put("comma_conversations", conversation("c1", { kind: "direct", isGroup: false })),
    put("comma_conversations", group({ groupPhotoStorageId: "picture" })),
    put("comma_messages", message("m1", "g1")),
    put("comma_attachments", { ...photo("a1", "photo-1", "g1"), thumbStorageId: "thumb" } as { _id: string }),
  ]) store(change);

  let place = 0;
  let changes: Change[] = [];
  let tell = () => {};
  const follow = (args: Record<string, unknown>) => {
    const news = place > ((args.after as number[] | undefined)?.[0] ?? place);
    return { version: 1, place: Array<number>(SHARDS).fill(place), urls: news ? { ...urls } : {}, more: false, refill: false, rows: news ? changes : [] };
  };
  const server = (following: boolean): Pick<DeviceServer, "query" | "watch"> => ({
    query: async (name, args) => name === "comma/copy:fill" ? { rows: [...tables[args.table as string]?.values() ?? []], urls: { ...urls }, cursor: "", done: true } : follow(args),
    watch: (_name, args, onValue) => { const run = () => onValue(follow(args)); if (following) tell = run; run(); return () => undefined; },
  });
  const said: string[] = [];
  const copy = await open(server(true), said);
  type Line = { _id: string; participants: { photoUrl?: string }[]; groupPhotoUrl?: string };
  const list = async (of: typeof copy) => ((await of.ask({ ask: "conversations" })).value as Line[]).toSorted((a, b) => a._id < b._id ? -1 : 1);
  /** Applies one step of the server, and checks the list against that of a copy which fills only now. */
  const after = async (step: Change[], addresses: Record<string, string | undefined> = {}) => {
    for (const [file, address] of Object.entries(addresses)) if (address === undefined) delete urls[file]; else urls[file] = address;
    for (const change of step) store(change);
    changes = step;
    place++;
    tell();
    await copy.idle();
    const lines = await list(copy);
    const fresh = await open(server(false), []);
    expect(lines).toEqual(await list(fresh));
    fresh.stop();
    return lines.flatMap((line) => [line.participants[0]!.photoUrl ?? null, line.groupPhotoUrl ?? null]);
  };

  // No step sends a conversation unless its own photo changes, so a line is right only if the copy knows what it was made from.
  expect(await after([])).toEqual(["face-1", null, "face-1", "picture-1"]);
  expect(await after([{ table: "comma_messages", id: "m1", row: null }, { table: "comma_attachments", id: "a1", row: null }, put("people", person({ photoStorageId: "face" }))], { face: "face-2", thumb: undefined }))
    .toEqual(["face-2", null, "face-2", "picture-1"]);
  expect(said).toEqual(["photo-1"]);
  expect(await after([put("people", person({ photoStorageId: "face" }))], { face: undefined }), "the file is gone").toEqual([null, null, null, "picture-1"]);
  expect(await after([put("people", person({ photoStorageId: "other" }))], { other: "other-1" }), "another file").toEqual(["other-1", null, "other-1", "picture-1"]);
  expect(await after([put("people", person({}))]), "no photo any more").toEqual([null, null, null, "picture-1"]);
  // The group's picture was also sent as a message. Its new address comes with that photo, and stays when the photo goes.
  const sent = { ...photo("a2", "photo-2", "g2"), thumbStorageId: "picture" };
  expect(await after([put("comma_messages", message("m2", "g2")), put("comma_attachments", sent)], { picture: "picture-2" }), "a file two rows share").toEqual([null, null, null, "picture-2"]);
  expect(await after([{ table: "comma_messages", id: "m2", row: null }, { table: "comma_attachments", id: "a2", row: null }])).toEqual([null, null, null, "picture-2"]);
  expect(said).toEqual(["photo-1", "photo-2"]);
  expect(await after([put("comma_conversations", group({}))]), "no picture any more").toEqual([null, null, null, null]);
  copy.stop();
});
