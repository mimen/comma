/**
 * The standing guard for the device's copy. deviceCopyTruth.vitest.ts says what is checked. The histories are drawn from
 * the code under test: the same code always plays the same ones, so a run can't pass once and fail the next time, and any
 * change to that code plays new ones. scripts/device-copy-truth.ts plays fresh ones for as long as you like.
 * COPY_HISTORIES and COPY_STEPS play more or longer ones, and COPY_REPLAY plays one a failure printed.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

import { normalizeModules } from "../test-utils.vitest";

import { seeded } from "./deviceCopySim.vitest";
import { planFrom, play, realEngine, report, type Plan } from "./deviceCopyTruth.vitest";

const engine = realEngine(normalizeModules(import.meta.glob("../**/*.*s"), import.meta.url));
const HISTORIES = Number(process.env.COPY_HISTORIES ?? 50);
const STEPS = Number(process.env.COPY_STEPS ?? 40);
const REPLAY = process.env.COPY_REPLAY;

const CLIENT = "../../apps/imsg/client/src";
const UNDER_TEST = [
  `${CLIENT}/device-copy/index.ts`, `${CLIENT}/device-copy/local-db.ts`, `${CLIENT}/device-copy/search.ts`, `${CLIENT}/lib/row-after.ts`,
  "copy.ts", "changeLog.ts", "followed.ts", "views.ts", "deviceCopySim.vitest.ts", "deviceCopyWorld.vitest.ts", "deviceCopyTruth.vitest.ts",
];

function seedOfTheCode(): number {
  const here = dirname(fileURLToPath(import.meta.url));
  let hash = 0x811c9dc5;
  for (const file of UNDER_TEST) for (const char of readFileSync(join(here, file), "utf8")) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193);
  return hash >>> 0;
}

/** Histories that failed once in many thousands, too rarely for the few played here to find their fault again. */
const FOUND = {
  "a window that ends where another one is, but took more steps, lists no record the disk lacks": [
    "718134655:40:0,2,8,13,14,16,17,18,19,20,23,24,25,26,29,31,32,34,35,37,38,39",
    "689841062:40:0,1,6,7,8,9,10,11,12,13,14,23,25,26,28,29,30,31,32,33,34,35,36,37,38,39",
  ],
};

describe("the device copy never shows what the server never said", () => {
  for (const [what, replays] of Object.entries(FOUND)) test(what, async () => {
    for (const replay of replays) await play(planFrom(replay), engine);
  }, 60_000);

  test(REPLAY ? `the replay ${REPLAY}` : `${HISTORIES} random histories of ${STEPS} steps`, async () => {
    const next = seeded(seedOfTheCode());
    const plans: Plan[] = REPLAY ? [planFrom(REPLAY)] : Array.from({ length: HISTORIES }, () => ({ seed: Math.floor(next() * 1e9), size: STEPS }));
    const total = { events: 0, answers: 0, incomplete: 0, moments: 0, did: {} as Record<string, number> };
    for (const plan of plans) {
      const tally = await play(plan, engine).catch(async (error: Error) => { throw new Error(await report(plan, engine, error.message)); });
      for (const key of ["events", "answers", "incomplete", "moments"] as const) total[key] += tally[key];
      for (const [what, count] of Object.entries(tally.did)) total.did[what] = (total.did[what] ?? 0) + count;
    }
    if (process.env.COPY_SAY) process.stdout.write(`${JSON.stringify(total)}\n`);
    // Answers the copy calls incomplete prove nothing, so most must not be.
    if (!REPLAY) expect(total.incomplete / total.answers).toBeLessThan(0.6);
  }, 3_600_000);
});
