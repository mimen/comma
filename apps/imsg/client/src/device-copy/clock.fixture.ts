/** A clock that a test moves. `after` is what `setTimeout` is, and returns what clears it. */
export function fakeClock(start = Date.UTC(2026, 11, 23, 18, 0, 0)) {
  let time = start;
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextId = 1;
  return {
    now: () => time,
    waiting: () => timers.size,
    after: (ms: number, run: () => void) => {
      const id = nextId++;
      timers.set(id, { at: time + ms, run });
      return () => { timers.delete(id); };
    },
    /** Time goes by and the timers stand still. The ones that are due go off with the next `advance`. */
    sleep(ms: number) { time += ms; },
    /** Time goes by, and every timer goes off when it is due, also one that another has only just set. */
    advance(ms: number) {
      const end = time + ms;
      let atOnce = 0;
      for (;;) {
        const [due] = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at);
        if (!due) break;
        const [id, { at, run }] = due;
        timers.delete(id);
        atOnce = at > time ? 0 : atOnce + 1;
        if (atOnce > 1_000) throw new Error("A timer keeps setting itself without any time passing");
        time = Math.max(time, at);
        run();
      }
      time = end;
    },
  };
}
