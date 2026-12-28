import { expect, mock, test } from "bun:test";
import type { ConversationId } from "@shared/types";

const stored = new Map<string, string>();
let hydrate: (value: string) => void = () => {};
const initial = new Promise<string>((resolve) => { hydrate = resolve; });
let readable = false;
mock.module("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => {
      if (!readable) throw new Error("The database could not be opened");
      return key === "imsg.drafts.v2" ? initial : stored.get(key) ?? null;
    },
    setItem: async (key: string, value: string) => { stored.set(key, value); },
  },
}));
const { confirmDraft, getConfirmedDraft, getDraft, hydrateDrafts, setDraft, subscribeDrafts } = await import("./drafts");

const id = (value: string) => value as ConversationId;

test("drafts that can't be read are not taken for none, and nothing is written over them", async () => {
  await hydrateDrafts();
  setDraft(id("typed meanwhile"), "half a sentence");
  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(stored.has("imsg.drafts.v2")).toBe(false);
  expect(getDraft(id("typed meanwhile"))).toBe("half a sentence");
  readable = true;
});

test("local edits win over hydration, invalid entries are dropped, and remote writes stay silent", async () => {
  const loading = hydrateDrafts();
  const alsoLoading = hydrateDrafts();
  const changes: string[] = [];
  const unsubscribe = subscribeDrafts((conversationId, text) => changes.push(`${conversationId}:${text}`));
  setDraft(id("typed"), "new edit");
  setDraft(id("cleared"), "");
  hydrate(JSON.stringify({ typed: "old", cleared: "old", invalid: 42, disk: "from disk" }));
  await Promise.all([loading, alsoLoading]);
  expect(getDraft(id("typed"))).toBe("new edit");
  expect(getDraft(id("cleared"))).toBe("");
  expect(getDraft(id("invalid"))).toBe("");
  expect(getDraft(id("disk"))).toBe("from disk");
  expect(getConfirmedDraft(id("disk"))).toBeUndefined();
  setDraft(id("remote"), "cloud", "remote");
  expect(getDraft(id("remote"))).toBe("cloud");
  expect(getConfirmedDraft(id("remote"))).toBe("cloud");
  confirmDraft(id("typed"), "new edit");
  expect(getConfirmedDraft(id("typed"))).toBe("new edit");
  confirmDraft(id("typed"), "");
  expect(getConfirmedDraft(id("typed"))).toBeUndefined();
  expect(changes).toEqual(["typed:new edit", "cleared:"]);
  unsubscribe();
  // The first save after that has everything.
  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(Object.keys(JSON.parse(stored.get("imsg.drafts.v2")!) as object).sort()).toEqual(["disk", "remote", "typed", "typed meanwhile"]);
  setDraft(id("blank"), "   ");
  expect(getDraft(id("blank"))).toBe("");
  expect(changes).toHaveLength(2);
});

test("typing without a pause is saved while it goes on, and its last words after it", async () => {
  const saved = () => (JSON.parse(stored.get("imsg.drafts.v2")!) as Record<string, { text: string } | undefined>).steady?.text;
  let text = "";
  for (let key = 0; key < 14; key++) {
    text += "a";
    setDraft(id("steady"), text);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  expect(saved()).toMatch(/^a+$/);
  await new Promise((resolve) => setTimeout(resolve, 450));
  expect(saved()).toBe(text);
});
