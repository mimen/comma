/** The copy's records in IndexedDB, and how they are sealed. */
import type { DeviceCipher, DeviceStorage, StoredWrite } from "./port";
import { SAVED_LIST, RETIRED_RANKING } from "./saved-list";

const DATABASE = "comma-copy";
const STORES = ["meta", "rows", "messages", "html"] as const;
/** Small sealed values that outlive the copy, such as the device's own login. */
const SECRETS = "secrets";
const IV_BYTES = 12;

const result = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("IndexedDB failed"));
});

async function connect(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE, 1);
  request.onupgradeneeded = () => { for (const store of [...STORES, SECRETS]) request.result.createObjectStore(store); };
  return await result(request);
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
      // In the same transaction: with the copy gone, nothing would ever ask for these to go.
      for (const name of [SAVED_LIST, RETIRED_RANKING]) transaction.objectStore(SECRETS).delete(name);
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
