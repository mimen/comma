/** Which photos the copy says are gone, for each way a message or an attachment can change. */
import { expect, test } from "bun:test";
import { SHARDS } from "../../../../../convex/comma/followed";
import { createDeviceCopy } from "./index";
import type { DeviceStorage } from "./port";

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
  const copy = createDeviceCopy({
    server: {
      query: async (name, args) => name === "comma/copy:fill" ? { rows: rows[args.table as string] ?? [], urls: {}, cursor: "", done: true } : follow(args),
      watch: (_name, args, onValue) => { tell = () => onValue(follow(args)); tell(); return () => undefined; },
      mutate: async () => null, connected: () => true, onConnection: () => () => undefined,
    },
    storage: memory(), cipher: { seal: async (bytes) => bytes, open: async (bytes) => bytes }, now: Date.now,
    after: (ms, run) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); },
    photosGone: (guids) => { said.push(...guids); },
  });
  await copy.start();
  await copy.idle();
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
