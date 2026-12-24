import { describe, expect, test } from "bun:test";
import { nativeCipher, nativeStorage, type NativeFs } from "./native-storage";

/**
 * Deterministic in-memory `NativeFs` with fault injection hooks to simulate mid-commit crashes
 * at any write or rename point.
 */
function makeMemoryFs() {
  const files = new Map<string, Uint8Array>();
  let failOn: ((op: string, path: string) => Error | null) | null = null;

  const keyOf = (parts: readonly string[]) => parts.join("/");
  const check = (op: string, parts: readonly string[]) => {
    const err = failOn?.(op, keyOf(parts));
    if (err) throw err;
  };

  const fs: NativeFs = {
    async readBytes(parts) {
      check("readBytes", parts);
      const found = files.get(keyOf(parts));
      return found ? found.slice() : null;
    },
    async writeBytes(parts, bytes) {
      check("writeBytes", parts);
      files.set(keyOf(parts), bytes.slice());
    },
    async renameFile(from, to) {
      check("renameFile", to);
      const fromKey = keyOf(from);
      const bytes = files.get(fromKey);
      if (!bytes) throw new Error(`ENOENT rename ${fromKey}`);
      files.set(keyOf(to), bytes.slice());
      files.delete(fromKey);
    },
    async removeFile(parts) {
      check("removeFile", parts);
      files.delete(keyOf(parts));
    },
    async removeDir(parts) {
      check("removeDir", parts);
      const prefix = parts.length === 0 ? "" : `${keyOf(parts)}/`;
      for (const key of [...files.keys()]) {
        if (prefix === "" || key.startsWith(prefix)) files.delete(key);
      }
    },
    async ensureDir(parts) {
      check("ensureDir", parts);
    },
    async listNames(parts) {
      check("listNames", parts);
      const prefix = parts.length === 0 ? "" : `${keyOf(parts)}/`;
      const names = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        names.add(slash === -1 ? rest : rest.slice(0, slash));
      }
      return [...names];
    },
  };

  return {
    fs,
    files,
    setFault(fn: ((op: string, path: string) => Error | null) | null) {
      failOn = fn;
    },
  };
}

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);

describe("nativeCipher", () => {
  test("seals and opens empty, binary, and JSON payloads identically", async () => {
    const cipher = nativeCipher();
    for (const payload of [
      new Uint8Array(0),
      new Uint8Array([0, 1, 2, 254, 255]),
      enc(JSON.stringify({ hello: "world", accent: "café", n: 42 })),
    ]) {
      const sealed = await cipher.seal(payload);
      expect(sealed.length).toBe(16 + payload.length);
      const opened = await cipher.open(sealed);
      expect(opened).toEqual(payload);
    }
  });

  test("rejects truncated headers, truncated payloads, extra trailing bytes, bad magic, and bit flips", async () => {
    const cipher = nativeCipher();
    const sealed = await cipher.seal(enc("important message payload"));

    // Truncated header.
    await expect(cipher.open(sealed.slice(0, 8))).rejects.toThrow(/Corrupted/);
    // Truncated payload.
    await expect(cipher.open(sealed.slice(0, sealed.length - 1))).rejects.toThrow(/Corrupted/);
    // Trailing extra byte.
    const extra = new Uint8Array(sealed.length + 1);
    extra.set(sealed);
    await expect(cipher.open(extra)).rejects.toThrow(/Corrupted/);

    // Bad magic byte.
    const badMagic = sealed.slice();
    badMagic[0] ^= 0xff;
    await expect(cipher.open(badMagic)).rejects.toThrow(/Corrupted/);

    // Single-bit flip in payload.
    const flippedPayload = sealed.slice();
    flippedPayload[flippedPayload.length - 3]! ^= 0x04;
    await expect(cipher.open(flippedPayload)).rejects.toThrow(/Corrupted/);

    // Single-bit flip in checksum field.
    const flippedCrc = sealed.slice();
    flippedCrc[10]! ^= 0x01;
    await expect(cipher.open(flippedCrc)).rejects.toThrow(/Corrupted/);
  });
});

describe("nativeStorage", () => {
  test("commits multi-store writes and deletes, handles special-char keys, and lists entries", async () => {
    const mem = makeMemoryFs();
    const storage = nativeStorage(mem.fs);

    const ok = await storage.commit([
      { store: "meta", key: "meta", value: enc("v1") },
      { store: "rows", key: "comma_conversations:12", value: enc("row-12") },
      { store: "rows", key: "counts:5", value: enc("count-5") },
      { store: "messages", key: "conv/a:b.c*d", value: enc("msgs") },
    ]);
    expect(ok).toBe(true);
    expect(dec(await storage.get("meta", "meta"))).toBe("v1");
    expect(dec(await storage.get("messages", "conv/a:b.c*d"))).toBe("msgs");

    const rowsEntries = new Map((await storage.entries("rows")).map(([k, v]) => [k, dec(v)]));
    expect(rowsEntries.get("comma_conversations:12")).toBe("row-12");
    expect(rowsEntries.get("counts:5")).toBe("count-5");
    expect(rowsEntries.size).toBe(2);

    // Delete + overwrite in one atomic commit.
    expect(await storage.commit([
      { store: "rows", key: "counts:5", value: null },
      { store: "meta", key: "meta", value: enc("v2") },
    ])).toBe(true);
    expect(await storage.get("rows", "counts:5")).toBeNull();
    expect(dec(await storage.get("meta", "meta"))).toBe("v2");
  });

  test("enforces CAS `only` check and serializes contending commits so exactly one wins", async () => {
    const mem = makeMemoryFs();
    const storage = nativeStorage(mem.fs);

    // Initial CAS with null succeeds.
    expect(await storage.commit(
      [{ store: "meta", key: "meta", value: enc("v1") }],
      { store: "meta", key: "meta", value: null },
    )).toBe(true);

    // Stale CAS fails without touching disk.
    expect(await storage.commit(
      [{ store: "meta", key: "meta", value: enc("bad") }, { store: "rows", key: "r1", value: enc("bad") }],
      { store: "meta", key: "meta", value: null },
    )).toBe(false);
    expect(dec(await storage.get("meta", "meta"))).toBe("v1");
    expect(await storage.get("rows", "r1")).toBeNull();

    // Two concurrent commits racing on the same `only` bytes: exactly one succeeds.
    const [r1, r2] = await Promise.all([
      storage.commit(
        [{ store: "meta", key: "meta", value: enc("winner-A") }, { store: "rows", key: "who", value: enc("A") }],
        { store: "meta", key: "meta", value: enc("v1") },
      ),
      storage.commit(
        [{ store: "meta", key: "meta", value: enc("winner-B") }, { store: "rows", key: "who", value: enc("B") }],
        { store: "meta", key: "meta", value: enc("v1") },
      ),
    ]);
    expect([r1, r2].filter(Boolean).length).toBe(1);
    const expected = r1 ? "A" : "B";
    expect(dec(await storage.get("meta", "meta"))).toBe(`winner-${expected}`);
    expect(dec(await storage.get("rows", "who"))).toBe(expected);
  });

  test("crash BEFORE tx-log commit point leaves previous state 100% intact and cleans stage artifacts", async () => {
    const mem = makeMemoryFs();
    const s1 = nativeStorage(mem.fs);
    await s1.commit([
      { store: "meta", key: "meta", value: enc("base") },
      { store: "rows", key: "k1", value: enc("old-1") },
    ]);

    // Crash while writing tx-log.tmp (before atomic rename to tx-log.bin).
    mem.setFault((op, path) => (op === "writeBytes" && path === "tx-log.tmp" ? new Error("power loss") : null));
    await expect(s1.commit([
      { store: "meta", key: "meta", value: enc("next") },
      { store: "rows", key: "k1", value: enc("new-1") },
      { store: "rows", key: "k2", value: enc("new-2") },
    ])).rejects.toThrow("power loss");
    mem.setFault(null);

    // Reopen fresh storage over the same filesystem: rollback is complete and stage/tmp are swept.
    const s2 = nativeStorage(mem.fs);
    expect(dec(await s2.get("meta", "meta"))).toBe("base");
    expect(dec(await s2.get("rows", "k1"))).toBe("old-1");
    expect(await s2.get("rows", "k2")).toBeNull();
    expect([...mem.files.keys()].some((k) => k.startsWith("stage/") || k.endsWith(".tmp"))).toBe(false);
  });

  test("crash AFTER tx-log commit point replays all remaining writes and deletes atomically on reopen", async () => {
    const mem = makeMemoryFs();
    const s1 = nativeStorage(mem.fs);
    await s1.commit([
      { store: "meta", key: "meta", value: enc("v1") },
      { store: "rows", key: "keep", value: enc("old-keep") },
      { store: "rows", key: "drop", value: enc("will-delete") },
    ]);

    // Allow tx-log.bin rename + first live file move, then crash on the second live file rename!
    let liveRenames = 0;
    mem.setFault((op, path) => {
      if (op === "renameFile" && path.startsWith("stores/")) {
        liveRenames += 1;
        if (liveRenames === 2) return new Error("crash mid-apply");
      }
      return null;
    });

    await expect(s1.commit([
      { store: "meta", key: "meta", value: enc("v2") },
      { store: "rows", key: "keep", value: enc("new-keep") },
      { store: "rows", key: "added", value: enc("fresh") },
      { store: "rows", key: "drop", value: null },
    ])).rejects.toThrow("crash mid-apply");
    mem.setFault(null);

    // tx-log.bin must still exist on disk until recovery finishes.
    expect(mem.files.has("tx-log.bin")).toBe(true);

    // Fresh storage instance recovers the committed transaction to 100% completion.
    const s2 = nativeStorage(mem.fs);
    expect(dec(await s2.get("meta", "meta"))).toBe("v2");
    expect(dec(await s2.get("rows", "keep"))).toBe("new-keep");
    expect(dec(await s2.get("rows", "added"))).toBe("fresh");
    expect(await s2.get("rows", "drop")).toBeNull();
    expect(mem.files.has("tx-log.bin")).toBe(false);
    expect([...mem.files.keys()].some((k) => k.startsWith("stage/") || k.endsWith(".tmp"))).toBe(false);
  });

  test("corrupted tx-log.bin is discarded safely without losing previously committed records", async () => {
    const mem = makeMemoryFs();
    const s1 = nativeStorage(mem.fs);
    await s1.commit([{ store: "meta", key: "meta", value: enc("safe") }]);
    mem.files.set("tx-log.bin", new Uint8Array([1, 2, 3, 4]));

    const s2 = nativeStorage(mem.fs);
    expect(dec(await s2.get("meta", "meta"))).toBe("safe");
    expect(mem.files.has("tx-log.bin")).toBe(false);
  });

  test("clear() removes every record and bus notifies sibling listeners", async () => {
    const mem = makeMemoryFs();
    const bus = new Set<() => void>();
    const s1 = nativeStorage(mem.fs, bus);
    const s2 = nativeStorage(mem.fs, bus);

    let pings = 0;
    const stop = s2.onOthers(() => { pings += 1; });
    s1.tellOthers();
    expect(pings).toBe(1);
    stop();
    s1.tellOthers();
    expect(pings).toBe(1);

    await s1.commit([
      { store: "meta", key: "meta", value: enc("v1") },
      { store: "messages", key: "c1", value: enc("hello") },
    ]);
    await s1.clear();
    expect(mem.files.size).toBe(0);
    expect(await s1.get("meta", "meta")).toBeNull();
    expect(await s1.entries("messages")).toEqual([]);
  });

  test("two windows sharing one NativeFs serialize commits and recovery without deleting each other's stage dir (seed=3090383355 regression)", async () => {
    const mem = makeMemoryFs();
    const bus = new Set<() => void>();
    const w1 = nativeStorage(mem.fs, bus);
    const w2 = nativeStorage(mem.fs, bus);

    // Seed base meta so both windows contend concurrently right after cold open (when w2 has not recovered yet!).
    await w1.commit([{ store: "meta", key: "meta", value: enc("v0") }]);

    // Run 20 concurrent overlapping commits from fresh w1/w2 pairs sharing mem.fs:
    // Previously w2's recoverIfNeeded -> sweepTempArtifacts wiped w1's active stage/<txId>/ mid-commit.
    for (let i = 1; i <= 20; i++) {
      const a = nativeStorage(mem.fs, bus);
      const b = nativeStorage(mem.fs, bus);
      const [ra, rb] = await Promise.all([
        a.commit(
          [{ store: "meta", key: "meta", value: enc(`v${i}-a`) }, { store: "rows", key: `k${i}`, value: enc(`a-${i}`) }],
          { store: "meta", key: "meta", value: i === 1 ? enc("v0") : (await w1.get("meta", "meta")) },
        ),
        b.commit(
          [{ store: "meta", key: "meta", value: enc(`v${i}-b`) }, { store: "rows", key: `k${i}`, value: enc(`b-${i}`) }],
          { store: "meta", key: "meta", value: i === 1 ? enc("v0") : (await w1.get("meta", "meta")) },
        ),
      ]);
      expect([ra, rb].filter(Boolean).length).toBeGreaterThanOrEqual(1);
    }

    // Now inject a mid-apply crash on w1 while w2 is concurrently queued behind it:
    // w2 must wait for w1's failure, then cleanly replay w1's committed tx-log.bin before its own read/commit!
    const prevMeta = await w1.get("meta", "meta");
    let liveRenames = 0;
    mem.setFault((op, path) => {
      if (op === "renameFile" && path.startsWith("stores/")) {
        liveRenames += 1;
        if (liveRenames === 2) return new Error("mid-apply crash");
      }
      return null;
    });

    const p1 = w1.commit(
      [
        { store: "meta", key: "meta", value: enc("after-crash") },
        { store: "rows", key: "crashed-row", value: enc("recovered-val") },
      ],
      { store: "meta", key: "meta", value: prevMeta },
    );
    // Clear fault right after p1 throws so w2's recovery succeeds cleanly.
    const p1Checked = p1.catch((err: unknown) => {
      mem.setFault(null);
      return err;
    });
    const p2 = w2.get("rows", "crashed-row");
    const [err1, rowSeenByW2] = await Promise.all([p1Checked, p2]);
    expect(err1).toBeInstanceOf(Error);
    expect(dec(rowSeenByW2)).toBe("recovered-val");
    expect(dec(await w2.get("meta", "meta"))).toBe("after-crash");
  });
});
