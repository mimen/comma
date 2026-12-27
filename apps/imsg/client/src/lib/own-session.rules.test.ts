/** The device's own session against the sign-in library's own rules for a token that is sent again. */
import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { createOwnSession, OWN_SESSION_KEY } from "./own-session";

const LIBRARY = `${import.meta.dir}/../../../../../node_modules/@convex-dev/auth/src/server/implementation`;
type Row = Record<string, unknown>;
type Tokens = { token: string; refreshToken: string };
mock.module(`${LIBRARY}/tokens.ts`, () => ({ generateToken: async () => "a token" }));
const { refreshSessionImpl } = await import(`${LIBRARY}/mutations/refreshSession.ts`) as { refreshSessionImpl: (ctx: unknown, args: { refreshToken: string }, provider: unknown, config: object) => Promise<Tokens | null> };

const HOUR = 60 * 60_000;
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

/** As much of a Convex database as the library asks for. */
function convex() {
  const rows = new Map<string, Row>();
  const insert = async (table: string, row: Row) => { const id = `${table}:${rows.size}`; rows.set(id, { ...row, _id: id, table }); return id; };
  const query = (found: Row[]) => ({
    withIndex: (_name: string, narrow: (q: unknown) => unknown) => {
      const wanted: [string, unknown][] = [];
      const q = { eq: (field: string, value: unknown) => { wanted.push([field, value]); return q; } };
      narrow(q);
      return query(found.filter((row) => wanted.every(([field, value]) => row[field] === value)));
    },
    filter: (test: (q: unknown) => (row: Row) => boolean) => query(found.filter(test({ field: (name: string) => name, eq: (field: string, value: unknown) => (row: Row) => row[field] === value }))),
    order: () => query([...found].reverse()),
    collect: async () => found,
    first: async () => found[0] ?? null,
  });
  const db = {
    insert, query: (table: string) => query([...rows.values()].filter((row) => row.table === table)),
    get: async (id: string) => rows.get(id) ?? null, normalizeId: (_table: string, id: string) => rows.has(id) ? id : null,
    patch: async (id: string, change: Row) => { rows.set(id, { ...rows.get(id), ...change }); }, delete: async (id: string) => { rows.delete(id); },
  };
  return {
    signIn: async () => {
      const expirationTime = Date.now() + 30 * 24 * HOUR;
      const sessionId = await insert("authSessions", { userId: "someone", expirationTime });
      return `${await insert("authRefreshTokens", { sessionId, expirationTime })}|${sessionId}`;
    },
    refresh: (refreshToken: string) => refreshSessionImpl({ db }, { refreshToken }, undefined, {}),
  };
}

async function device() {
  const server = convex();
  const disk = { value: JSON.stringify({ refreshToken: await server.signIn(), mintedAt: Date.now() }), refuses: false };
  const window = () => createOwnSession({
    storage: { getItem: async (key) => key === OWN_SESSION_KEY ? disk.value : null, setItem: async (_key, value) => { if (disk.refuses) throw new Error("QuotaExceededError"); disk.value = value; } },
    mint: async () => null, refresh: server.refresh, now: Date.now,
  });
  return { server, disk, window };
}

test("a disk that refuses every renewed sign-in for days costs nobody the session, though windows open and close", async () => {
  const { disk, window } = await device();
  expect(await window().renew()).toBe("a token");
  disk.refuses = true;
  const stays = window();
  for (let hour = 0; hour < 72; hour++) {
    jest.advanceTimersByTime(HOUR);
    expect(await stays.renew(), `after ${hour} hours`).toBe("a token");
    expect(await window().renew(), `a new window after ${hour} hours`).toBe("a token");
  }
  disk.refuses = false;
  jest.advanceTimersByTime(HOUR);
  expect([await stays.renew(), await window().renew()]).toEqual(["a token", "a token"]);
});

test("renewing with a sign-in that isn't stored ends the session, which is why nothing here does", async () => {
  const { server, disk, window } = await device();
  disk.refuses = true;
  const { refreshToken } = JSON.parse(disk.value) as { refreshToken: string };
  const unsaved = await server.refresh(refreshToken);
  jest.advanceTimersByTime(HOUR);
  await server.refresh(unsaved!.refreshToken);
  jest.advanceTimersByTime(HOUR);
  expect(await window().renew()).toBeNull();
});
