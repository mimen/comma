import { expect, test } from "bun:test";

// Its own process: React's scheduler chooses how it wakes itself once, when its code first runs.
if (process.env.COMMA_SCHEDULER_CHILD !== "1") {
  test("React's scheduler goes on after its channel died", async () => {
    const child = Bun.spawn([process.execPath, "test", "--timeout", "30000", import.meta.filename], {
      cwd: import.meta.dir, env: { ...process.env, COMMA_SCHEDULER_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, output: exit ? stdout + stderr : "" }).toEqual({ exit: 0, output: "" });
  }, 30_000);
} else {
  type Scheduler = { unstable_scheduleCallback: (priority: number, run: () => void) => void };
  const NORMAL = 3;
  let silent = false;
  const Real = globalThis.MessageChannel;
  Object.assign(globalThis, {
    MessageChannel: class extends Real {
      constructor() {
        super();
        const early = !silent;
        const post = this.port2.postMessage.bind(this.port2);
        this.port2.postMessage = ((message: unknown) => { if (!(silent && early)) post(message); }) as typeof this.port2.postMessage;
      }
    },
  });
  const ran = (scheduler: Scheduler) => new Promise<boolean>((resolve) => {
    scheduler.unstable_scheduleCallback(NORMAL, () => resolve(true));
    setTimeout(() => resolve(false), 1000);
  });

  test("work is done before and after the channels made so far fell silent, and nobody else gets our setImmediate", async () => {
    const theirs = globalThis.setImmediate;
    const scheduler = require("./scheduler.web") as Scheduler;
    expect(globalThis.setImmediate).toBe(theirs);
    expect(await ran(scheduler)).toBe(true);
    silent = true;
    expect(await ran(scheduler)).toBe(true);
    expect(await ran(scheduler)).toBe(true);
  });
}
