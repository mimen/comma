/** A database that goes on when the browser closes its connections. */

/** Asked only after a failure. A connection that was closed refuses every transaction from then on. */
function isOpen(db: IDBDatabase, store: string): boolean {
  try {
    db.transaction(store);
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
 * out right when it is done twice. `store` is any one the database has, to see whether a connection still works.
 */
export async function reopening(connect: () => Promise<IDBDatabase>, store: string): Promise<Database> {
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
        }, (error: unknown) => isOpen(db, store) ? one.fail(error) : closed(db));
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
