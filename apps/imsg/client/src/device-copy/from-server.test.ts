import { describe, expect, test } from "bun:test";
import { getFunctionName, type FunctionReference } from "convex/server";
import { serverAnswers } from "./from-server";
import type { Answer } from "./port";

type Row = { _id: string; text?: string; dateCreated?: number; conversationId?: string };

/** Convex's side: pages of a list end where they first ended, and every live page is told of a change at the same moment. */
function convex(rows: Row[]) {
  const ends = new Map<string, string>();
  const live = new Map<string, { listeners: Set<() => void>; args: Args; name: string }>();
  const asked: { name: string; args: unknown }[] = [];
  let loaded = Infinity;
  let error: Error | null = null;
  type Args = { paginationOpts?: { cursor: string | null; numItems: number; id?: number } } & Record<string, unknown>;
  const page = ({ cursor, numItems }: { cursor: string | null; numItems: number }, key: string) => {
    const start = cursor === null ? 0 : rows.findIndex((row) => row._id === cursor) + 1;
    if (!ends.has(key)) ends.set(key, rows.slice(start, start + numItems).at(-1)?._id ?? "");
    const end = rows.findIndex((row) => row._id === ends.get(key)) + 1;
    return { page: rows.slice(start, end), isDone: end >= rows.length, continueCursor: ends.get(key)! };
  };
  const client = {
    query: async (reference: FunctionReference<"query">, args: Record<string, unknown>) => {
      asked.push({ name: getFunctionName(reference), args });
      return rows;
    },
    watchQuery: (reference: FunctionReference<"query">, args: Record<string, unknown>) => {
      const name = getFunctionName(reference);
      const key = `${name}:${JSON.stringify(args)}`;
      return {
        localQueryResult: () => {
          if (error) throw error;
          const at = [...live.keys()].indexOf(key);
          if (at < 0 || at >= loaded) return undefined;
          return (args as Args).paginationOpts ? page((args as Args).paginationOpts!, key) : { name, args };
        },
        onUpdate: (callback: () => void) => {
          const entry = live.get(key) ?? { listeners: new Set<() => void>(), args: args as Args, name };
          live.set(key, entry);
          entry.listeners.add(callback);
          return () => {
            entry.listeners.delete(callback);
            if (entry.listeners.size === 0) live.delete(key);
          };
        },
      };
    },
  };
  const tell = () => { for (const { listeners } of [...live.values()]) for (const listener of [...listeners]) listener(); };
  return {
    client, asked,
    live: () => [...live.values()].map(({ name, args }) => ({ name, cursor: args.paginationOpts?.cursor, numItems: args.paginationOpts?.numItems, id: args.paginationOpts?.id })),
    set(next: Row[]) { rows = next; tell(); },
    /** Only this many live queries have answered. */
    load(count: number) { loaded = count; tell(); },
    fail(next: Error | null) { error = next; tell(); },
  };
}

const ids = (from: number, to: number): Row[] => Array.from({ length: to - from + 1 }, (_, i) => ({ _id: `r${from + i}` }));
const idsOf = (answer: Answer | undefined) => {
  const value = answer?.value as Row[] | { rows: Row[] } | undefined;
  return (Array.isArray(value) ? value : value?.rows ?? []).map((row) => row._id);
};

function follow(server: ReturnType<typeof convex>, question: Parameters<ReturnType<typeof serverAnswers>["follow"]>[0]) {
  const answers: Answer[] = [];
  const errors: Error[] = [];
  const stop = serverAnswers(server.client).follow(question, (answer) => answers.push(answer), (error) => errors.push(error));
  return { answers, errors, stop };
}

describe("a list", () => {
  test("shows its first page while the rest is on its way, and says when it is all there", () => {
    const server = convex(ids(1, 120));
    server.load(0);
    const { answers, stop } = follow(server, { ask: "conversations" });
    expect(answers).toEqual([]);
    server.load(1);
    expect(idsOf(answers.at(-1))).toHaveLength(25);
    expect(answers.at(-1)!.complete).toBe(false);
    server.load(Infinity);
    expect(idsOf(answers.at(-1))).toEqual(ids(1, 120).map((row) => row._id));
    expect(answers.at(-1)!.complete).toBe(true);
    expect(server.live().map((page) => page.numItems)).toEqual([25, 50, 50]);
    stop();
    expect(server.live()).toEqual([]);
  });

  test("a conversation that moves to the top is there once, on every step", () => {
    const server = convex(ids(1, 60));
    const { answers } = follow(server, { ask: "conversations" });
    answers.length = 0;
    server.set([{ _id: "r40" }, ...ids(1, 39), ...ids(41, 60)]);
    expect(answers.length).toBeGreaterThan(0);
    for (const answer of answers) {
      expect(idsOf(answer)).toHaveLength(60);
      expect(new Set(idsOf(answer)).size).toBe(60);
    }
    expect(idsOf(answers.at(-1))[0]).toBe("r40");
  });

  test("a required split replaces its page once both halves have arrived", () => {
    const left = ids(1, 25), right = ids(26, 50);
    const listeners = new Set<() => void>();
    let markSplit = false;
    let halvesLanded = false;
    const client = {
      query: async () => [],
      watchQuery(_ref: FunctionReference<"query">, args: Record<string, unknown>) {
        const { cursor, endCursor } = args.paginationOpts as { cursor: string | null; endCursor?: string };
        return {
          onUpdate(callback: () => void) { listeners.add(callback); return () => { listeners.delete(callback); }; },
          localQueryResult() {
            if (endCursor) return halvesLanded
              ? { page: cursor ? right : left, isDone: true, continueCursor: endCursor } : undefined;
            return markSplit
              ? { page: left, isDone: true, continueCursor: "r50", splitCursor: "r25", pageStatus: "SplitRequired" }
              : { page: [...left, ...right], isDone: true, continueCursor: "r50" };
          },
        };
      },
    };
    const answers: Answer[] = [];
    const stop = serverAnswers(client).follow({ ask: "conversations" }, (answer) => answers.push(answer), (error) => { throw error; });
    expect(idsOf(answers.at(-1))).toHaveLength(50);
    markSplit = true;
    for (const tell of [...listeners]) tell();
    expect(idsOf(answers.at(-1))).toHaveLength(50);
    halvesLanded = true;
    for (const tell of [...listeners]) tell();
    expect(idsOf(answers.at(-1))).toEqual([...left, ...right].map((row) => row._id));
    expect(listeners.size).toBe(2);
    stop();
    expect(listeners.size).toBe(0);
  });

  test("starts over when Convex no longer knows its pages, and reports a refusal that lasts", () => {
    const server = convex(ids(1, 60));
    const { answers, errors } = follow(server, { ask: "conversations" });
    answers.length = 0;
    server.fail(new Error("InvalidCursor: the query changed"));
    expect(server.live().map((page) => page.cursor)).toEqual([null]);
    expect(server.live()[0]!.id, "a new query, or Convex would have nothing new to say about it").toBeDefined();
    server.fail(null);
    expect(idsOf(answers.at(-1))).toHaveLength(60);
    expect(errors).toEqual([]);
    server.fail(new Error("InvalidCursor: again"));
    server.fail(new Error("InvalidCursor: and again"));
    expect(errors).toHaveLength(1);
  });

  test("an empty one is an answer, not a wait", () => {
    const { answers } = follow(convex([]), { ask: "emailThreads" });
    expect(answers).toEqual([{ value: [], complete: true }]);
  });
});

describe("a conversation's messages", () => {
  test("come as many as asked, a page at a time, and never short of that", () => {
    const server = convex(ids(1, 130));
    server.load(1);
    const { answers } = follow(server, { ask: "messages", conversationId: "c1", count: 100 });
    expect(answers).toEqual([]);
    server.load(2);
    expect(idsOf(answers.at(-1))).toHaveLength(100);
    expect(answers.at(-1)!.value).toMatchObject({ done: false });
    expect(server.live()).toHaveLength(2);
  });

  test("say so when the conversation starts there", () => {
    const { answers } = follow(convex(ids(1, 7)), { ask: "messages", conversationId: "c1", count: 50 });
    expect(answers.at(-1)).toEqual({ value: { rows: ids(1, 7), done: true }, complete: true });
  });

  test("a new message arrives without asking for the older pages again", () => {
    const server = convex(ids(1, 130));
    const { answers } = follow(server, { ask: "messages", conversationId: "c1", count: 100 });
    const before = server.live();
    server.set([{ _id: "new" }, ...ids(1, 130)]);
    expect(idsOf(answers.at(-1)).slice(0, 2)).toEqual(["new", "r1"]);
    expect(server.live()).toEqual(before);
  });

  test("a refused read is reported and shows nothing", () => {
    const server = convex(ids(1, 5));
    server.load(0);
    const { answers, errors } = follow(server, { ask: "messages", conversationId: "c1", count: 50 });
    server.fail(new Error("Unauthorized"));
    expect(answers).toEqual([]);
    expect(errors.map((error) => error.message)).toEqual(["Unauthorized"]);
  });
});

test("a conversation and a window are asked for as they are", () => {
  const server = convex([]);
  expect(follow(server, { ask: "conversation", conversationId: "c1" }).answers).toEqual([
    { value: { name: "comma/queries:getConversation", args: { conversationId: "c1" } }, complete: true }]);
  expect(follow(server, { ask: "window", conversationId: "c1", around: 5 }).answers).toEqual([
    { value: { name: "comma/history:messageWindow", args: { conversationId: "c1", around: 5 } }, complete: true }]);
});

describe("search", () => {
  const rows: Row[] = [
    { _id: "a", text: "Lemon cake", dateCreated: 1, conversationId: "c1" },
    { _id: "b", text: "only lemon", dateCreated: 3, conversationId: "c2" },
    { _id: "c", text: "cake with lemon", dateCreated: 2, conversationId: "c3" },
  ];

  test("keeps the messages with every word, newest first, and says it may not be all", async () => {
    const server = convex(rows);
    const answer = await serverAnswers(server.client).search({ ask: "search", query: "lemon cake", count: 1, exceptPlatform: "gmail" });
    expect(answer).toEqual({ value: { rows: [rows[2]], total: 2, conversationIds: ["c3", "c1"] }, complete: false });
    expect(server.asked).toEqual([{ name: "comma/queries:searchMessages", args: { query: "lemon cake", exceptPlatform: "gmail" } }]);
  });

  test("one letter finds nothing there and doesn't ask", async () => {
    const server = convex(rows);
    expect((await serverAnswers(server.client).search({ ask: "search", query: "l", count: 5 })).value).toEqual({ rows: [], total: 0, conversationIds: [] });
    expect(server.asked).toEqual([]);
  });
});
