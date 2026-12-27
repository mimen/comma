/**
 * The long version of convex/comma/deviceCopyTruth.test.ts, started by hand. It plays fresh random histories against
 * the device's copy until the time is up, and prints a replay for each that fails.
 *
 *   bun scripts/device-copy-truth.ts [--minutes 10] [--histories 100000] [--steps 40] [--workers 2] [--keep-going] [--replay <printed> [--trace]]
 */
import { join, relative } from "node:path";
import { parseArgs } from "node:util";

import { Glob } from "bun";

import { planFrom, play, realEngine, report, type Plan } from "../convex/comma/deviceCopyTruth.vitest";

const { values } = parseArgs({ options: {
  minutes: { type: "string", default: "10" }, histories: { type: "string", default: "1000000" }, steps: { type: "string", default: "40" },
  "keep-going": { type: "boolean", default: false },
  workers: { type: "string", default: "2" }, replay: { type: "string" }, trace: { type: "boolean", default: false }, one: { type: "boolean", default: false }, first: { type: "boolean", default: false },
} });

const convexDir = join(import.meta.dir, "../convex");
export const modules = Object.fromEntries([...new Glob("**/*.{ts,js}").scanSync(convexDir)]
  .filter((path) => !/\.(test|vitest|d)\.ts$/.test(path) && !path.includes("node_modules"))
  .map((path) => [`../../${relative(convexDir, join(convexDir, path))}`, () => import(join(convexDir, path))]));

const engine = realEngine(modules);
const total = { histories: 0, failed: 0, events: 0, answers: 0, incomplete: 0, moments: 0, did: {} as Record<string, number> };
type Total = typeof total;
function add(some: Omit<Total, "histories" | "failed"> & Partial<Total>): void {
  for (const key of ["events", "answers", "incomplete", "moments"] as const) total[key] += some[key];
  total.failed += some.failed ?? 0;
  total.histories += some.histories ?? 1;
  for (const [what, count] of Object.entries(some.did)) total.did[what] = (total.did[what] ?? 0) + count;
}

async function run(plans: Iterable<Plan>, until: number): Promise<void> {
  for (const plan of plans) {
    if (performance.now() > until) return;
    try {
      add(await play(plan, engine));
    } catch (error) {
      total.failed++;
      total.histories++;
      // For device-copy-faults.ts: that one failed is all it asks.
      if (values.first) return console.log(`FIRST seed ${plan.seed}: ${(error as Error).message.split("\n")[0]}`);
      if (total.failed <= 5) console.log(await report(plan, engine, (error as Error).message), "\n");
      else console.log(`Replay ${plan.seed}:${plan.size}: ${(error as Error).message}`);
      if (total.failed >= 5 && !values["keep-going"]) return;
    }
  }
}

const started = performance.now();
const until = started + Number(values.minutes) * 60_000;
const workers = Number(values.workers);
if (values.replay && values.trace) await play(planFrom(values.replay), engine, console.log).then(add, (error: Error) => { console.log(error.message); total.failed++; });
else if (values.replay) await run([planFrom(values.replay)], until);
else if (workers > 1 && !values.one) {
  const histories = Number(values.histories);
  await Promise.all(Array.from({ length: workers }, async (_, worker) => {
    const share = String(Math.floor(histories / workers) + Number(worker < histories % workers));
    const child = Bun.spawn([process.execPath, import.meta.path, "--one", "--minutes", values.minutes, "--histories", share, "--steps", values.steps, ...(values["keep-going"] ? ["--keep-going"] : [])], { stdout: "pipe", stderr: "inherit" });
    const lines = (await new Response(child.stdout).text()).trim().split("\n");
    const last = lines.pop()!;
    if (lines.length) console.log(lines.join("\n"));
    add(JSON.parse(last) as Total);
  }));
} else {
  await run((function* () { for (let i = 0; i < Number(values.histories); i++) yield { seed: Math.floor(Math.random() * 1e9), size: Number(values.steps) }; })(), until);
}
console.log(values.one ? JSON.stringify(total) : `${total.histories} histories, ${total.failed} failed, in ${Math.round((performance.now() - started) / 1000)} s: ${JSON.stringify(total)}`);
process.exit(total.failed ? 1 : 0);
