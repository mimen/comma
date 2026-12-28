/**
 * Crash-safe native file storage and integrity-checked cipher for the iPhone/React Native device copy.
 *
 * - Files live under `Paths.cache/comma-copy/` (Library/Caches) using `expo-file-system` (protected at rest by iOS Data
 *   Protection since Hermes has no WebCrypto). iOS leaves that folder out of backups, and may clear all or part of it when
 *   space is short; what is missing then reads as damage and is filled again. Nothing the user wrote may live here:
 *   drafts, waiting sends and the login are in AsyncStorage.
 * - Multi-file `commit(writes, only)` is strictly all-or-nothing via a staged redo log:
 *     1. Check optional CAS `only` against live disk bytes inside the serialized mutex.
 *     2. Write every non-null payload into `stage/<txId>/<i>.bin`.
 *     3. Write a checksummed manifest to `tx-log.tmp` and atomically rename to `tx-log.bin` (commit point).
 *     4. Move every staged file to `stores/<store>/<encKey>.bin`, then delete `tx-log.bin` and `stage/<txId>`.
 *   A crash before step 3 rolls back cleanly on next open; a crash at or after step 3 replays to completion.
 */
import type { DeviceCipher, DeviceStorage, StoredWrite } from "./port";

export const NATIVE_COPY_DIR = "comma-copy";

const MAGIC = [0x43, 0x4d, 0x43, 0x31] as const; // "CMC1"
const HEADER_BYTES = 20;
const STORES_DIR = "stores";
const STAGE_DIR = "stage";
const TX_LOG_TMP = "tx-log.tmp";
const TX_LOG_BIN = "tx-log.bin";
const RECORD_SUFFIX = ".bin";
const TMP_SUFFIX = ".tmp";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * A check over a record, four bytes at a time: the phone's engine runs this uncompiled, and one byte at a time a long
 * conversation spent longer here than on everything else. Every step can be undone, so a change to any one word always shows.
 */
function checkOf(payload: Uint8Array): number {
  const bytes = payload.byteOffset % 4 === 0 ? payload : payload.slice();
  const count = bytes.length >>> 2;
  const words = new Uint32Array(bytes.buffer, bytes.byteOffset, count);
  let check = bytes.length;
  for (let i = 0; i < count; i++) check = Math.imul((check << 13 | check >>> 19) + words[i]! | 0, 0x9e3779b1);
  for (let i = count * 4; i < bytes.length; i++) check = Math.imul((check << 13 | check >>> 19) + bytes[i]! | 0, 0x9e3779b1);
  return check >>> 0;
}

/**
 * Native cipher relying on iOS Data Protection at rest while framing every stored record with a
 * versioned header, its length and a check, so truncated or corrupted files fail closed.
 *
 * No two records are alike, even of the same content, as with the random part of the web's encryption. A commit goes
 * through only while the disk holds the very record it was built on, so one that equals an older one would let a late write
 * through. The mark only has to differ, not to be secret.
 */
export function nativeCipher(): DeviceCipher {
  return {
    async seal(bytes: Uint8Array): Promise<Uint8Array> {
      const out = new Uint8Array(HEADER_BYTES + bytes.length);
      out.set(MAGIC);
      out.set(bytes, HEADER_BYTES);
      const view = new DataView(out.buffer);
      view.setUint32(4, bytes.length, false);
      const [mark, more] = [Math.random() * 2 ** 32, Math.random() * 2 ** 32];
      view.setUint32(12, mark, false);
      view.setUint32(16, more, false);
      view.setUint32(8, checkOf(bytes) ^ mark ^ more, false);
      return out;
    },
    async open(bytes: Uint8Array): Promise<Uint8Array> {
      if (bytes.length < HEADER_BYTES) throw new Error("Corrupted native record: truncated header");
      if (MAGIC.some((byte, i) => bytes[i] !== byte)) throw new Error("Corrupted native record: invalid magic");
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (bytes.length !== HEADER_BYTES + view.getUint32(4, false)) throw new Error("Corrupted native record: length mismatch");
      const payload = bytes.slice(HEADER_BYTES);
      if (view.getUint32(8, false) !== (checkOf(payload) ^ view.getUint32(12, false) ^ view.getUint32(16, false)) >>> 0) throw new Error("Corrupted native record: checksum mismatch");
      return payload;
    },
  };
}

/** Minimal filesystem adapter for `nativeStorage`, injectable for crash/CAS unit tests without Simulator. */
export interface NativeFs {
  readBytes(parts: readonly string[]): Promise<Uint8Array | null>;
  writeBytes(parts: readonly string[], bytes: Uint8Array): Promise<void>;
  renameFile(from: readonly string[], to: readonly string[]): Promise<void>;
  removeFile(parts: readonly string[]): Promise<void>;
  removeDir(parts: readonly string[]): Promise<void>;
  ensureDir(parts: readonly string[]): Promise<void>;
  listNames(parts: readonly string[]): Promise<string[]>;
}

/** Backs `NativeFs` with Expo SDK 57 `expo-file-system` (`Paths.cache/comma-copy/`). */
export function expoNativeFs(rootName = NATIVE_COPY_DIR): NativeFs {
  let modPromise: Promise<typeof import("expo-file-system")> | null = null;
  const load = () => (modPromise ??= import("expo-file-system"));

  const getRoot = async () => {
    const { Directory, Paths } = await load();
    return new Directory(Paths.cache, rootName);
  };

  return {
    async readBytes(parts) {
      const { File } = await load();
      const file = new File(await getRoot(), ...parts);
      if (!file.exists) return null;
      return new Uint8Array(await file.bytes());
    },
    async writeBytes(parts, bytes) {
      const { Directory, File } = await load();
      const root = await getRoot();
      if (parts.length > 1) {
        const parent = new Directory(root, ...parts.slice(0, -1));
        if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
      } else if (!root.exists) {
        root.create({ intermediates: true, idempotent: true });
      }
      const file = new File(root, ...parts);
      file.write(bytes);
    },
    async renameFile(from, to) {
      const { Directory, File } = await load();
      const root = await getRoot();
      if (to.length > 1) {
        const parent = new Directory(root, ...to.slice(0, -1));
        if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
      }
      const src = new File(root, ...from);
      const dst = new File(root, ...to);
      await src.move(dst, { overwrite: true });
    },
    async removeFile(parts) {
      const { File } = await load();
      const file = new File(await getRoot(), ...parts);
      if (file.exists) file.delete();
    },
    async removeDir(parts) {
      const { Directory } = await load();
      const root = await getRoot();
      const dir = parts.length === 0 ? root : new Directory(root, ...parts);
      if (dir.exists) dir.delete();
    },
    async ensureDir(parts) {
      const { Directory } = await load();
      const root = await getRoot();
      const dir = parts.length === 0 ? root : new Directory(root, ...parts);
      if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    },
    async listNames(parts) {
      const { Directory } = await load();
      const root = await getRoot();
      const dir = parts.length === 0 ? root : new Directory(root, ...parts);
      if (!dir.exists) return [];
      return dir.list().map((entry) => entry.name);
    },
  };
}

function encodeSegment(raw: string): string {
  return encodeURIComponent(raw).replace(/\./g, "%2E").replace(/\*/g, "%2A");
}

function decodeSegment(encoded: string): string {
  return decodeURIComponent(encoded);
}

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a === b || (a !== null && b !== null && a.length === b.length && a.every((byte, i) => byte === b[i]));
}

interface TxOp {
  store: string;
  key: string;
  /** Staged filename inside `stage/<txId>/`, or null for a delete. */
  staged: string | null;
  /** The staged file's first bytes, which hold its length and check. Empty for a delete. */
  head: number[];
}

interface TxManifest {
  txId: string;
  ops: TxOp[];
}

function parseManifest(bytes: Uint8Array): TxManifest | null {
  try {
    const parsed = JSON.parse(decoder.decode(bytes)) as Partial<TxManifest>;
    if (typeof parsed.txId !== "string" || !Array.isArray(parsed.ops)) return null;
    for (const op of parsed.ops) {
      if (
        !op
        || typeof op !== "object"
        || typeof op.store !== "string"
        || typeof op.key !== "string"
        || (op.staged !== null && typeof op.staged !== "string")
        || !Array.isArray(op.head)
      ) {
        return null;
      }
    }
    return parsed as TxManifest;
  } catch {
    return null;
  }
}

interface SharedFsState {
  queue: Promise<void>;
  recoveryEpoch: number;
  seq: number;
}

const sharedFsStates = new WeakMap<NativeFs, SharedFsState>();

function stateForFs(fs: NativeFs): SharedFsState {
  let state = sharedFsStates.get(fs);
  if (!state) {
    state = { queue: Promise.resolve(), recoveryEpoch: 0, seq: 0 };
    sharedFsStates.set(fs, state);
  }
  return state;
}

export function nativeStorage(
  fs: NativeFs = expoNativeFs(),
  bus: Set<() => void> = new Set(),
): DeviceStorage {
  const manifestCipher = nativeCipher();
  const shared = stateForFs(fs);
  let recoveredEpoch = -1;

  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = shared.queue.then(fn, fn);
    shared.queue = next.then(() => undefined, () => undefined);
    return next;
  };

  const recordPath = (store: string, key: string): [string, string, string] => [
    STORES_DIR,
    encodeSegment(store),
    `${encodeSegment(key)}${RECORD_SUFFIX}`,
  ];

  const applyManifest = async (manifest: TxManifest): Promise<void> => {
    const staged = new Set(await fs.listNames([STAGE_DIR, manifest.txId]));
    for (const op of manifest.ops) {
      const storeSeg = encodeSegment(op.store);
      if (op.staged !== null) {
        if (!staged.has(op.staged)) {
          // Moved before the app was killed, or lost. An older record left under the new place would pass for current,
          // so anything but the file that was staged goes, and the copy notices and fills again.
          const held = await fs.readBytes(recordPath(op.store, op.key));
          if (!sameBytes(held?.slice(0, HEADER_BYTES) ?? null, Uint8Array.from(op.head))) await fs.removeFile(recordPath(op.store, op.key));
          continue;
        }
        // Moved, not copied: that needs no room, so a disk that fills up here still finishes.
        await fs.ensureDir([STORES_DIR, storeSeg]);
        await fs.renameFile([STAGE_DIR, manifest.txId, op.staged], recordPath(op.store, op.key));
      } else {
        await fs.removeFile(recordPath(op.store, op.key));
      }
    }
    await fs.removeFile([TX_LOG_BIN]);
    await fs.removeDir([STAGE_DIR, manifest.txId]);
  };

  const sweepTempArtifacts = async (): Promise<void> => {
    await fs.removeFile([TX_LOG_TMP]);
    const stagedDirs = await fs.listNames([STAGE_DIR]);
    for (const dir of stagedDirs) {
      await fs.removeDir([STAGE_DIR, dir]);
    }
    const storeDirs = await fs.listNames([STORES_DIR]);
    for (const storeSeg of storeDirs) {
      const files = await fs.listNames([STORES_DIR, storeSeg]);
      for (const name of files) {
        if (name.endsWith(TMP_SUFFIX)) {
          await fs.removeFile([STORES_DIR, storeSeg, name]);
        }
      }
    }
  };

  const recoverIfNeeded = async (): Promise<void> => {
    if (recoveredEpoch === shared.recoveryEpoch) return;
    await fs.removeFile([TX_LOG_TMP]);
    const rawLog = await fs.readBytes([TX_LOG_BIN]);
    if (rawLog) {
      let manifest: TxManifest | null = null;
      try {
        manifest = parseManifest(await manifestCipher.open(rawLog));
      } catch {
        manifest = null;
      }
      if (manifest) {
        await applyManifest(manifest);
      } else {
        await fs.removeFile([TX_LOG_BIN]);
      }
    }
    await sweepTempArtifacts();
    recoveredEpoch = shared.recoveryEpoch;
  };

  return {
    get(store, key) {
      return serialized(async () => {
        await recoverIfNeeded();
        return await fs.readBytes(recordPath(store, key));
      });
    },

    entries(store) {
      return serialized(async () => {
        await recoverIfNeeded();
        const storeSeg = encodeSegment(store);
        const names = await fs.listNames([STORES_DIR, storeSeg]);
        const out: Array<[string, Uint8Array]> = [];
        for (const name of names) {
          if (!name.endsWith(RECORD_SUFFIX)) continue;
          const bytes = await fs.readBytes([STORES_DIR, storeSeg, name]);
          if (!bytes) continue;
          const key = decodeSegment(name.slice(0, -RECORD_SUFFIX.length));
          out.push([key, bytes]);
        }
        return out;
      });
    },

    commit(writes, only) {
      return serialized(async () => {
        await recoverIfNeeded();
        if (only) {
          const current = await fs.readBytes(recordPath(only.store, only.key));
          if (!sameBytes(current, only.value)) return false;
        }
        // Deduplicate by (store, key), last write wins.
        const deduped = new Map<string, StoredWrite>();
        for (const write of writes) deduped.set(`${write.store}\0${write.key}`, write);
        const finalWrites = [...deduped.values()];
        if (finalWrites.length === 0) return true;

        const txId = `${Date.now()}-${++shared.seq}`;
        const ops: TxOp[] = [];
        try {
          await fs.ensureDir([STAGE_DIR, txId]);
          for (let i = 0; i < finalWrites.length; i++) {
            const write = finalWrites[i]!;
            if (write.value !== null) {
              const staged = `${i}${RECORD_SUFFIX}`;
              await fs.writeBytes([STAGE_DIR, txId, staged], write.value);
              ops.push({ store: write.store, key: write.key, staged, head: [...write.value.subarray(0, HEADER_BYTES)] });
            } else {
              ops.push({ store: write.store, key: write.key, staged: null, head: [] });
            }
          }
          const manifest: TxManifest = { txId, ops };
          const sealedLog = await manifestCipher.seal(encoder.encode(JSON.stringify(manifest)));
          await fs.writeBytes([TX_LOG_TMP], sealedLog);
          // Commit point: once `tx-log.bin` exists, recovery replays every op to completion.
          await fs.renameFile([TX_LOG_TMP], [TX_LOG_BIN]);
          await applyManifest(manifest);
          return true;
        } catch (error) {
          shared.recoveryEpoch += 1;
          recoveredEpoch = -1;
          throw error;
        }
      });
    },

    clear() {
      return serialized(async () => {
        await fs.removeFile([TX_LOG_TMP]);
        await fs.removeFile([TX_LOG_BIN]);
        await fs.removeDir([STAGE_DIR]);
        await fs.removeDir([STORES_DIR]);
        recoveredEpoch = shared.recoveryEpoch;
      });
    },

    tellOthers() {
      for (const listener of bus) listener();
    },

    onOthers(run) {
      bus.add(run);
      return () => { bus.delete(run); };
    },
  };
}
