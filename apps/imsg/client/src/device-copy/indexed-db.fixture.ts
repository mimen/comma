/**
 * As much of IndexedDB as the copy uses, in memory. Like the real one, it runs transactions one after another, takes back
 * what an aborted one wrote, and won't delete a database someone has open.
 */

interface Request { result?: unknown; error: unknown; onsuccess?: () => void; onerror?: () => void; onupgradeneeded?: () => void; onblocked?: () => void }
interface Transaction { error: unknown; oncomplete?: () => void; onabort?: () => void; abort(): void; objectStore(store: string): unknown }
/** `landing`: everything asked of it is done, and only the answer that it is written is still on its way. */
interface Running { landing: boolean; end(error: unknown, landed: boolean, told?: Told): void }
/** When whoever waited hears that the connection closed: before a later use can notice, after that, or not at all. */
export type Told = "at once" | "late" | "never";

export function fakeIndexedDb() {
  const disk = new Map<string, Map<string, Map<string, unknown>>>();
  const connections = new Map<string, number>();
  const running = new Set<Running>();
  const closing = new Set<() => void>();
  let turn: Promise<void> = Promise.resolve();
  let life = 0;
  let opened = 0;
  let refuseOpens = 0;
  const broken = new Map<string, string>();
  let onLanding: (() => void) | null = null;

  const tell = (told: Told, run: () => void, steps = told === "late" ? 20 : 0): void =>
    queueMicrotask(steps > 0 ? () => tell(told, run, steps - 1) : run);

  const begin = (name: string): Transaction => {
    const undo: (() => void)[] = [];
    const waiting: { request: Request; step: () => unknown }[] = [];
    let over = false;
    let finish = () => {};
    const self: Running = {
      landing: false,
      end: (error, landed, told = "at once") => {
        if (over) return;
        over = true;
        running.delete(self);
        if (!landed) for (const back of undo.reverse()) back();
        transaction.error = error;
        if (told === "never") return finish();
        tell(told, () => {
          for (const { request } of waiting.splice(0)) { request.error = error; request.onerror?.(); }
          transaction.onabort?.();
          finish();
        });
      },
    };
    const next = () => queueMicrotask(() => {
      if (over) return;
      const first = waiting[0];
      if (first) {
        first.request.result = first.step();
        waiting.shift();
        first.request.onsuccess?.();
        return next();
      }
      self.landing = true;
      if (undo.length > 0) onLanding?.();
      queueMicrotask(() => {
        if (over) return;
        over = true;
        running.delete(self);
        transaction.oncomplete?.();
        finish();
      });
    });
    const transaction: Transaction = {
      error: null,
      abort: () => self.end(null, false),
      objectStore: (store) => {
        const rows = disk.get(name)?.get(store);
        if (!rows) throw new Error(`no object store ${store}`);
        const ask = (step: () => unknown) => {
          const request: Request = { error: null };
          waiting.push({ request, step });
          return request;
        };
        const change = (step: () => void) => ask(() => {
          const before = [...rows];
          undo.push(() => { rows.clear(); for (const [key, value] of before) rows.set(key, value); });
          step();
        });
        return {
          get: (key: string) => ask(() => rows.get(key)),
          getAll: () => ask(() => [...rows.values()]),
          getAllKeys: () => ask(() => [...rows.keys()]),
          put: (value: unknown, key: string) => change(() => { rows.set(key, value); }),
          delete: (key: string) => change(() => { rows.delete(key); }),
          clear: () => change(() => { rows.clear(); }),
        };
      },
    };
    running.add(self);
    turn = turn.then(() => new Promise<void>((resolve) => {
      if (over) return resolve();
      finish = resolve;
      next();
    }));
    return transaction;
  };

  const connect = (name: string, born: number) => {
    const connection: { onclose?: () => void; [name: string]: unknown } = {
      close: () => { if (born === life) connections.set(name, connections.get(name)! - 1); },
      objectStoreNames: { contains: (store: string) => disk.get(name)!.has(store) },
      createObjectStore: (store: string) => { disk.get(name)!.set(store, new Map()); },
      transaction: () => {
        if (born !== life) throw new DOMException("The database connection is closing.", "InvalidStateError");
        return begin(name);
      },
    };
    closing.add(() => connection.onclose?.());
    return connection;
  };

  return {
    disk,
    /** How many connections have ever been opened. */
    opened: () => opened,
    /** How many connections to this database are open now. */
    inUse: (name: string) => connections.get(name) ?? 0,
    /** The next so many tries to open a connection fail. */
    refuseOpens: (count: number) => { refuseOpens = count; },
    /** Every try to open this database fails with these words, whatever is in it, and it is not listed. Null mends it. */
    breakForGood: (words: string | null, name = "comma-copy") => { if (words === null) broken.delete(name); else broken.set(name, words); },
    /** Runs whenever a write has only its answer left to come. */
    onLanding: (run: (() => void) | null) => { onLanding = run; },
    /**
     * Closes every open connection for good, as WebKit does when it replaces its network process. What was on its way
     * fails with an UnknownError, and whatever is asked of the connection later with an InvalidStateError. `landed`: a
     * write that only had its answer left to come is on the disk all the same. The connection's own event comes last.
     */
    closeAll: (landed = false, told: Told = "at once") => {
      life++;
      connections.clear();
      for (const one of [...running]) one.end(new DOMException("An internal error was encountered in the Indexed Database server", "UnknownError"), landed && one.landing, told);
      for (const event of closing) tell(told, event);
      closing.clear();
    },
    api: {
      open: (name: string) => {
        const request: Request = { error: null };
        const born = life;
        queueMicrotask(() => {
          if (broken.has(name)) {
            request.error = new DOMException(broken.get(name), "UnknownError");
            return request.onerror?.();
          }
          if (refuseOpens > 0 || born !== life) {
            refuseOpens = Math.max(0, refuseOpens - 1);
            request.error = new DOMException("The database could not be opened", "UnknownError");
            return request.onerror?.();
          }
          const isNew = !disk.has(name);
          if (isNew) disk.set(name, new Map());
          connections.set(name, (connections.get(name) ?? 0) + 1);
          opened++;
          request.result = connect(name, born);
          if (isNew) request.onupgradeneeded?.();
          request.onsuccess?.();
        });
        return request;
      },
      databases: async () => [...disk.keys()].filter((name) => !broken.has(name)).map((name) => ({ name, version: 1 })),
      deleteDatabase: (name: string) => {
        const request: Request = { error: null };
        queueMicrotask(() => {
          if (connections.get(name)) return request.onblocked?.();
          disk.delete(name);
          request.onsuccess?.();
        });
        return request;
      },
    },
  };
}
