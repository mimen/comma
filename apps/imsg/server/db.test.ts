import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OverlayDb } from "./db";

// bun:sqlite supports ":memory:", which keeps these cases isolated and fast.
let db: OverlayDb;

beforeEach(() => {
  db = new OverlayDb(":memory:");
});

describe("ai_meta", () => {
  test("returns null for an unset key", () => {
    expect(db.getAiMeta("anchor")).toBeNull();
  });

  test("round-trips a value", () => {
    db.setAiMeta("anchor", "uuid-1");
    expect(db.getAiMeta("anchor")).toBe("uuid-1");
  });

  test("upserts rather than duplicating", () => {
    db.setAiMeta("person_summary_budget", "a");
    db.setAiMeta("person_summary_budget", "b");
    expect(db.getAiMeta("person_summary_budget")).toBe("b");
  });

  test("drops retired suggestion tables when opening an existing overlay db", () => {
    const path = join(mkdtempSync(join(tmpdir(), "overlay-")), "imsg.db");
    const old = new Database(path, { create: true });
    old.exec(`
      CREATE TABLE suggestion_result_cache (conversation_id TEXT PRIMARY KEY);
      CREATE TABLE suggestion_feedback (id TEXT PRIMARY KEY);
      CREATE TABLE suggestion_cache (chat_guid TEXT PRIMARY KEY);
    `);
    old.close();
    new OverlayDb(path);
    const check = new Database(path);
    try {
      const tables = check.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'suggestion%'",
      ).all();
      expect(tables).toEqual([]);
    } finally {
      check.close();
    }
  });
});

describe("attachment_transcript", () => {
  test("caches transcripts by attachment GUID", () => {
    expect(db.getAttachmentTranscript("a1")).toBeNull();
    db.setAttachmentTranscript("a1", "hello from the voice note");
    db.setAttachmentTranscript("a2", "another note");
    expect(db.getAttachmentTranscript("a1")).toBe("hello from the voice note");
    expect(db.getAttachmentTranscript("a2")).toBe("another note");
  });

  test("updates an existing attachment cache entry", () => {
    db.setAttachmentTranscript("a1", "first");
    db.setAttachmentTranscript("a1", "corrected");
    expect(db.getAttachmentTranscript("a1")).toBe("corrected");
  });
});

describe("comma_media_queue upgrade", () => {
  /** A queue from before per-stage retries, with one file that had failed twice. */
  function oldFile(): string {
    const path = join(mkdtempSync(join(tmpdir(), "overlay-")), "imsg.db");
    const old = new Database(path, { create: true });
    old.exec(`PRAGMA journal_mode = WAL; CREATE TABLE comma_media_queue (guid TEXT PRIMARY KEY, mime_type TEXT, filename TEXT, created_at INTEGER NOT NULL,
      thumb_done INTEGER NOT NULL DEFAULT 0, original_done INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);
      INSERT INTO comma_media_queue (guid, created_at, attempts) VALUES ('photo', 1, 2);`);
    old.close();
    return path;
  }

  test("the other process adding a column between this one's check and its own ALTER does not stop it starting", () => {
    const path = oldFile();
    const other = new Database(path);
    const exec = Database.prototype.exec;
    let raced = false;
    const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string) {
      if (!raced && sql.startsWith("ALTER TABLE comma_media_queue")) {
        raced = true;
        try { other.query(sql).run(); } catch { /* locked out, which is the fix */ }
      }
      return exec.call(this, sql);
    });
    try {
      const upgraded = new OverlayDb(path);
      expect(raced).toBe(true);
      expect(upgraded.nextMedia("thumb", 5)).toEqual([{ guid: "photo", mimeType: null, filename: null, attempts: 2 }]);
    } finally { spy.mockRestore(); other.close(); }
  });

  test("a process that waited for the other's upgrade finds it done and keeps the counts it carried over", () => {
    const path = oldFile();
    const first = new OverlayDb(path);
    first.markMedia("photo", "thumb", "offline");
    expect(new OverlayDb(path).nextMedia("thumb", 5)).toEqual([{ guid: "photo", mimeType: null, filename: null, attempts: 3 }]);
  });
});
