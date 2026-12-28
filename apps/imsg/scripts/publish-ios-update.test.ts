import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isIosBuildExpired, planIosRelease } from "./publish-ios-update";

const NOW = Date.parse("2026-12-24T04:00:00Z");

const build = (
  id: string,
  status: string,
  hash: string | null,
  expirationDate: string | null = "2027-01-05T00:00:00Z",
) => ({
  id,
  status,
  fingerprint: hash ? { hash } : null,
  expirationDate,
});

describe("isIosBuildExpired", () => {
  test("detects expired builds and treats missing or future timestamps as active", () => {
    expect(isIosBuildExpired({ expirationDate: "2026-12-23T16:10:29.473Z" }, NOW)).toBe(true);
    expect(isIosBuildExpired({ expirationDate: "2026-12-24T04:00:00Z" }, NOW)).toBe(true);
    expect(isIosBuildExpired({ expirationDate: "2027-01-05T00:00:00Z" }, NOW)).toBe(false);
    expect(isIosBuildExpired({ expirationDate: null }, NOW)).toBe(false);
    expect(isIosBuildExpired({}, NOW)).toBe(false);
  });
});

describe("planIosRelease", () => {
  test("publishes OTA when a non-expired finished build carries the current runtime", () => {
    expect(planIosRelease("abc", [build("old", "FINISHED", "zzz"), build("b1", "FINISHED", "abc")], NOW))
      .toEqual({ kind: "publish", buildId: "b1", expiresAt: "2027-01-05T00:00:00Z" });
  });

  test("flags an expired finished build instead of offering it as a valid install", () => {
    expect(
      planIosRelease(
        "323f7016",
        [build("9103ca72", "FINISHED", "323f7016", "2026-12-23T16:10:29.473Z")],
        NOW,
      ),
    ).toEqual({
      kind: "publish-expired",
      buildId: "9103ca72",
      expiredAt: "2026-12-23T16:10:29.473Z",
    });
  });

  test("prefers an active finished build or in-flight build over an expired finished build", () => {
    expect(
      planIosRelease(
        "abc",
        [
          build("expired", "FINISHED", "abc", "2026-12-23T16:10:29.473Z"),
          build("fresh", "FINISHED", "abc", "2027-01-05T00:00:00Z"),
        ],
        NOW,
      ),
    ).toEqual({ kind: "publish", buildId: "fresh", expiresAt: "2027-01-05T00:00:00Z" });

    expect(
      planIosRelease(
        "abc",
        [
          build("expired", "FINISHED", "abc", "2026-12-23T16:10:29.473Z"),
          build("rebuilding", "IN_PROGRESS", "abc", null),
        ],
        NOW,
      ),
    ).toEqual({ kind: "wait", buildId: "rebuilding" });
  });

  test("waits on an in-flight build for the current runtime instead of starting another", () => {
    expect(planIosRelease("abc", [build("b2", "IN_QUEUE", "abc"), build("old", "FINISHED", "zzz")], NOW))
      .toEqual({ kind: "wait", buildId: "b2" });
  });

  test("starts a build when no build matches, even if an older runtime finished or this one errored", () => {
    expect(planIosRelease("abc", [build("old", "FINISHED", "zzz"), build("bad", "ERRORED", "abc")], NOW))
      .toEqual({ kind: "needs-build" });
    expect(planIosRelease("abc", [build("legacy", "FINISHED", null)], NOW)).toEqual({ kind: "needs-build" });
  });
});

describe("a deploy whose app no build can run", () => {
  const SHA = "a".repeat(40);

  /** Runs the script with a made-up `bunx` that answers as EAS would and writes down what it was asked. */
  function deploy(builds: readonly object[], ...flags: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "comma-ios-"));
    try {
      const calls = join(dir, "calls");
      writeFileSync(join(dir, "bunx"), `#!/bin/sh
echo "$2" >> "${calls}"
case "$2" in
  fingerprint:generate) echo '{"hash":"new-runtime"}' ;;
  build:list) echo '${JSON.stringify(builds)}' ;;
  build) echo '[{"id":"started"}]' ;;
esac
`, { mode: 0o755 });
      const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "publish-ios-update.ts"), SHA, ...flags], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, EXPO_TOKEN: "made-up", IMSG_DEPLOY_STATE_DIR: dir },
      });
      const record = join(dir, "ios-release.json");
      return {
        ok: run.exitCode === 0,
        said: run.stderr.toString() + run.stdout.toString(),
        asked: readFileSync(calls, "utf8").trim().split("\n"),
        recorded: existsSync(record) ? readFileSync(record, "utf8") : null,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("fails, says how to start one, and starts none", () => {
    const { ok, said, asked, recorded } = deploy([build("b1", "FINISHED", "old-runtime"), build("b2", "ERRORED", "new-runtime")]);
    expect({ ok, asked, recorded }).toEqual({ ok: false, asked: ["fingerprint:generate", "build:list"], recorded: null });
    expect(said).toContain("needs a new build");
    expect(said).toContain(`publish-ios-update.ts ${SHA} --start-build`);
  });

  test("starts one when a person asks for it", () => {
    const { ok, asked, recorded } = deploy([], "--start-build");
    expect({ ok, asked }).toEqual({ ok: true, asked: ["fingerprint:generate", "build:list", "build"] });
    expect(recorded).toContain("started");
  });

  test("still publishes the update when a build can run it", () => {
    const { ok, asked } = deploy([build("b1", "FINISHED", "new-runtime", null)]);
    expect({ ok, asked }).toEqual({ ok: true, asked: ["fingerprint:generate", "build:list", "update"] });
  });
});
