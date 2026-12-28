/**
 * Runs the device copy off the page's thread: its decryption, its writes and its searches never hold up typing or
 * scrolling. The page lends it the one Convex connection the app already has. Built by scripts/post-export.ts.
 */
import { createDeviceCopy } from "./index";
import { pageServer } from "./page-server";
import type { Database } from "./reopening";
import { SAVED_LIST } from "./saved-list";
import { openDatabase, webCipher, webSecrets, webStorage } from "./web-storage";
import { rowsOf, type FromWorker, type ToWorker } from "./wire";

const page = self as unknown as { postMessage(message: FromWorker): void; onmessage: ((event: MessageEvent<ToWorker>) => void) | null };

const { server, setConnected, value, error } = pageServer((message) => page.postMessage(message));
const follows = new Map<number, () => void>();

const AGAIN_MS = 1_000;
const AGAIN_AT_MOST_MS = 60_000;
/** WebKit's words for a database that was left half-made or is damaged. It never opens again, after a restart either. */
const NEVER_OPENS = /Database metadata version on disk \(\) |Stored database version \(\) |Stored database name does not match /;

/**
 * Tries until the database is open, less and less often: WebKit can end it while it opens, which says nothing about the
 * next time. What the page asks waits meanwhile, and the screens show the server's answers.
 */
async function opened(): Promise<Database> {
  let never = 0;
  for (let wait = AGAIN_MS; ; wait = Math.min(wait * 2, AGAIN_AT_MOST_MS)) {
    try {
      return await openDatabase();
    } catch (error) {
      never = NEVER_OPENS.test(String(error)) ? never + 1 : 0;
      if (wait === AGAIN_MS || never === 3) unavailable(error, never === 3);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

const unavailable = (error: unknown, neverOpens = false) => page.postMessage({ type: "unavailable", message: error instanceof Error ? error.message : String(error), neverOpens });

async function run(key: Uint8Array): Promise<void> {
  const db = await opened();
  const cipher = await webCipher(key);
  const storage = webStorage(db);
  void webSecrets(db, cipher).removeItem(SAVED_LIST).catch(() => undefined);
  const copy = createDeviceCopy({
    server,
    storage: {
      ...storage,
      // Said first: if the app quits in between, the copy is still there to erase itself again.
      clear: () => {
        page.postMessage({ type: "erased" });
        return storage.clear();
      },
    },
    cipher,
    now: Date.now,
    after: (ms, step) => {
      const timer = setTimeout(step, ms);
      return () => clearTimeout(timer);
    },
    photosGone: (guids) => page.postMessage({ type: "photos_gone", guids }),
  });
  const tellStatus = () => page.postMessage({ type: "status", status: copy.status(), place: copy.place() });
  copy.onStatus(tellStatus);

  const receive = (message: ToWorker): void => {
    switch (message.type) {
      case "key":
        return;
      case "connected":
        return setConnected(message.connected);
      case "value":
        return value(message.id, message.value);
      case "error":
        return error(message.id, message.message);
      case "ask":
        copy.ask(message.question, true).then((answer) => page.postMessage({ type: "answer", id: message.id, answer }),
          (error: unknown) => page.postMessage({ type: "failed", id: message.id, message: String(error) }));
        return;
      case "act":
        copy.act(message.act).then((value) => page.postMessage({ type: "answer", id: message.id, answer: { value, complete: true } }),
          (error: unknown) => page.postMessage({ type: "failed", id: message.id, message: error instanceof Error ? error.message : String(error) }));
        return;
      case "follow": {
        // The page keeps a row it already has, so a list with one new message redraws one row.
        const sent = new Map<string, { row: unknown; text: string }>();
        follows.set(message.id, copy.follow(message.question, (answer) => {
          const split = rowsOf(answer.value);
          if (!split) return page.postMessage({ type: "answer", id: message.id, answer });
          const changed: { _id: string }[] = [];
          const ids = split.rows.map((row) => row._id);
          for (const row of split.rows) {
            const last = sent.get(row._id);
            // A line of a list that no change has touched is still the same object.
            if (last?.row === row) continue;
            const text = JSON.stringify(row);
            sent.set(row._id, { row, text });
            if (last?.text !== text) changed.push(row);
          }
          const kept = new Set(ids);
          for (const id of sent.keys()) if (!kept.has(id)) sent.delete(id);
          page.postMessage({ type: "rows", id: message.id, ids, changed, rest: split.rest, complete: answer.complete, place: answer.place });
        }, true));
        return;
      }
      case "settle":
        void copy.idle().then(() => page.postMessage({ type: "answer", id: message.id, answer: { value: null, complete: true } }));
        return;
      case "unfollow":
        follows.get(message.id)?.();
        follows.delete(message.id);
        return;
    }
  };
  for (const message of early.splice(0)) receive(message);
  page.onmessage = (event) => receive(event.data);
  await copy.start();
  tellStatus();
}

const early: ToWorker[] = [];
page.onmessage = ({ data }) => {
  if (data.type !== "key") return void early.push(data);
  run(data.key).catch((error: unknown) => unavailable(error));
};
