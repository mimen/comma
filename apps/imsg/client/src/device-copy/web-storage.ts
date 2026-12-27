/** The copy's records in IndexedDB, and how they are sealed. */
import type { DeviceCipher, DeviceStorage, StoredWrite } from "./port";
import { SAVED_LIST } from "./saved-list";

const DATABASE = "comma-copy";
const STORES = ["meta", "rows", "messages", "html"] as const;
/** Small sealed values that outlive the copy, such as the device's own login. */
const SECRETS = "secrets";
const IV_BYTES = 12;

const result = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("IndexedDB failed"));
});

async function openNamed(name: string): Promise<IDBDatabase> {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => { for (const store of [...STORES, SECRETS]) request.result.createObjectStore(store); };
  return await result(request);
}

/**
 * WebKit's words for a database whose own entries it can't find or read. Either its process ended while the file was being
 * made, before anything could be stored in it, or that part of a full one is damaged. It never opens again, after a
 * restart either, and nothing tells which of the two it is.
 */
const NEVER_OPENS = /^(Database metadata version on disk \(\) |Stored database version \(\) |Stored database name does not match )/;
export const neverOpens = (error: unknown): boolean => error instanceof Error && NEVER_OPENS.test(error.message);

/**
 * Opens the newest database that was made in place of one that never opens, or the first one if there is none. The list
 * leaves out a broken one. Asked together with the first opening, it takes no time of its own.
 */
async function connect(): Promise<IDBDatabase> {
  const [first, list] = await Promise.allSettled([openNamed(DATABASE), indexedDB.databases()]);
  const newest = list.status === "fulfilled" && list.value.map(({ name }) => name ?? "").filter((name) => name.startsWith(`${DATABASE}-`)).sort().pop();
  if (newest) {
    if (first.status === "fulfilled") first.value.close();
    return await openNamed(newest);
  }
  if (first.status === "fulfilled") return first.value;
  throw list.status === "rejected" ? list.reason : first.reason;
}

/**
 * Makes a new database beside one that never opens again, and deletes nothing: what is in the old file stays there. One
 * window at a time, and each looks once more first, so that they all go on with the same one.
 */
export async function replaceDatabase(): Promise<boolean> {
  return await navigator.locks.request("comma-copy-replace", async () => {
    try {
      (await connect()).close();
      return false;
    } catch (error) {
      if (!neverOpens(error)) throw error;
    }
    (await openNamed(`${DATABASE}-${Date.now()}`)).close();
    return true;
  });
}

/** Asked only after a failure. A connection that was closed refuses every transaction from then on. */
function isOpen(db: IDBDatabase): boolean {
  try {
    db.transaction(STORES[0]);
    return true;
  } catch {
    return false;
  }
}

/** Runs one use of the database over a connection that works. */
export type Database = <T>(use: (db: IDBDatabase) => Promise<T>) => Promise<T>;

interface Unanswered { over(db: IDBDatabase): void; fail(error: unknown): void }

/**
 * WebKit closes every connection for good when it replaces its network process, which can happen at any time. What has no
 * answer by then is done once more over a new one, in the order it was asked and before anything asked since, so an older
 * write never lands on a newer one. It may have been done the first time, with only the answer lost: every use has to come
 * out right when it is done twice.
 */
export async function openDatabase(): Promise<Database> {
  // In the order asked.
  const unanswered = new Set<Unanswered>();
  let current: IDBDatabase | null = null;
  let opening = false;

  const open = async (): Promise<void> => {
    opening = true;
    const db = await connect().finally(() => { opening = false; });
    current = db;
    db.onclose = () => closed(db);
    for (const one of unanswered) one.over(db);
  };
  const reopen = (): void => {
    if (opening || unanswered.size === 0) return;
    open().catch((error: unknown) => { for (const one of unanswered) one.fail(error); });
  };
  /** Heard from the connection itself, or from the first use that it refuses. Nothing waits for the others to fail. */
  const closed = (db: IDBDatabase): void => {
    if (current !== db) return;
    current = null;
    reopen();
  };

  await open();
  return <T>(use: (db: IDBDatabase) => Promise<T>) => new Promise<T>((resolve, reject) => {
    let tries = 0;
    const one: Unanswered = {
      over: (db) => {
        // No more than once more: reading something broken may be what ends the process.
        if (++tries > 2) return one.fail(new Error("The database closed twice"));
        (async () => await use(db))().then((value) => {
          unanswered.delete(one);
          resolve(value);
        }, (error: unknown) => isOpen(db) ? one.fail(error) : closed(db));
      },
      fail: (error) => {
        unanswered.delete(one);
        reject(error);
      },
    };
    unanswered.add(one);
    if (current) one.over(current); else reopen();
  });
}

const same = (a: Uint8Array | null, b: Uint8Array | null) =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((byte, i) => byte === b[i]));

export function webStorage(database: Database): DeviceStorage {
  const others = new BroadcastChannel("comma-copy");
  return {
    get: (store, key) => database(async (db) => (await result(db.transaction(store).objectStore(store).get(key)) as Uint8Array | undefined) ?? null),
    entries: (store) => database(async (db) => {
      const from = db.transaction(store).objectStore(store);
      const [keys, values] = await Promise.all([result(from.getAllKeys()), result(from.getAll() as IDBRequest<Uint8Array[]>)]);
      return keys.map((key, i) => [String(key), values[i]!]);
    }),
    // Done a second time after it had landed, it finds its own bytes instead of `only` and answers false, like any write
    // that came too late. The copy then looks at the disk and sees that it holds what it wanted to store.
    commit: (writes: readonly StoredWrite[], only?: StoredWrite) => database((db) => new Promise<boolean>((resolve, reject) => {
      const stores = [...new Set([...writes, ...(only ? [only] : [])].map(({ store }) => store))];
      // Strict: once this says it is written, a power cut can't take it back.
      const transaction = db.transaction(stores, "readwrite", { durability: "strict" });
      let refused = false;
      const write = () => {
        for (const { store, key, value } of writes) {
          if (value) transaction.objectStore(store).put(value, key);
          else transaction.objectStore(store).delete(key);
        }
      };
      if (only) {
        const held = transaction.objectStore(only.store).get(only.key) as IDBRequest<Uint8Array | undefined>;
        held.onsuccess = () => {
          if (same(held.result ?? null, only.value)) return write();
          refused = true;
          transaction.abort();
        };
      } else write();
      transaction.oncomplete = () => resolve(true);
      transaction.onabort = () => refused ? resolve(false) : reject(transaction.error ?? new Error("The write was refused"));
    })),
    clear: () => database((db) => new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([...STORES, SECRETS], "readwrite");
      for (const store of STORES) transaction.objectStore(store).clear();
      // In the same transaction: with the copy gone, nothing would ever ask for this to go.
      transaction.objectStore(SECRETS).delete(SAVED_LIST);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("Clearing was refused"));
    })),
    tellOthers: () => others.postMessage(0),
    onOthers: (run) => {
      others.addEventListener("message", run);
      return () => others.removeEventListener("message", run);
    },
  };
}

/**
 * Sealed items by name. One sealed under another key reads as absent. One the database can't give right now fails, so that
 * nobody takes it for absent.
 */
export function webSecrets(database: Database, cipher: DeviceCipher) {
  const write = (run: (store: IDBObjectStore) => void) => database((db) => new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(SECRETS, "readwrite", { durability: "strict" });
    run(transaction.objectStore(SECRETS));
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("The write was refused"));
  }));
  return {
    getItem: async (name: string): Promise<string | null> => {
      const sealed = await database((db) => result(db.transaction(SECRETS).objectStore(SECRETS).get(name))) as Uint8Array | undefined;
      return sealed ? await cipher.open(sealed).then((bytes) => new TextDecoder().decode(bytes), () => null) : null;
    },
    setItem: async (name: string, value: string): Promise<void> => {
      const sealed = await cipher.seal(new TextEncoder().encode(value));
      await write((store) => { store.put(sealed, name); });
    },
    removeItem: (name: string): Promise<void> => write((store) => { store.delete(name); }),
    getAllKeys: async (): Promise<string[]> =>
      (await database((db) => result(db.transaction(SECRETS).objectStore(SECRETS).getAllKeys()))).map(String),
  };
}

/**
 * AES-GCM under the key the Mac shell keeps in the login keychain (lib/desktop-shell.ts, `messageCopyKey`). It is never
 * stored here: WebKit would wrap it for this exact build of the shell, and the next one would hang on a keychain prompt.
 */
export async function webCipher(key: Uint8Array): Promise<DeviceCipher> {
  const held = await crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  return {
    seal: async (bytes) => {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, held, bytes as BufferSource));
      const out = new Uint8Array(IV_BYTES + sealed.length);
      out.set(iv);
      out.set(sealed, IV_BYTES);
      return out;
    },
    open: async (bytes) => new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, IV_BYTES) }, held, bytes.slice(IV_BYTES) as BufferSource)),
  };
}
