/**
 * What surrounds a device copy in the truth tests: time, the disk, the connection and the cipher, all driven by one
 * seeded queue of events. Nothing here waits on a real clock, so a run is fast and the same seed always plays the same way.
 */
import type { DeviceCipher, DeviceServer, DeviceStorage, StoredWrite } from "../../apps/imsg/client/src/device-copy/port";

export const START = Date.UTC(2026, 11, 23, 12);

export type Random = () => number;
export const seeded = (seed: number): Random => () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};
export const pick = <T>(random: Random, from: readonly T[]): T => from[Math.floor(random() * from.length)]!;

const { setImmediate: realImmediate, setTimeout: realTimeout, Date: RealDate } = globalThis;
const realRandom = Math.random;

/** Lets every promise that can go on do so. The copy waits on nothing but `DeviceDeps`, so then it stands still. */
const drain = () => new Promise<void>((resolve) => { realImmediate(resolve); });

interface Event { at: number; order: number; run: () => void | Promise<void> }

export class Sim {
  now = START;
  random: Random = seeded(1);
  /** Runs after every event, once all that follows from it has run. */
  afterEvent: () => Promise<void> = async () => {};
  events = 0;
  private order = 0;
  private readonly queue = new Set<Event>();
  /** What the server scheduled for later, by when. */
  readonly scheduled: { at: number; run: () => void }[] = [];

  after(ms: number, run: () => void | Promise<void>): () => void {
    const event = { at: this.now + Math.max(0, ms), order: this.order++, run };
    this.queue.add(event);
    return () => { this.queue.delete(event); };
  }

  private next(): Event | null {
    let next: Event | null = null;
    for (const event of this.queue) if (!next || event.at < next.at || (event.at === next.at && event.order < next.order)) next = event;
    return next;
  }

  private async run(event: Event): Promise<void> {
    this.queue.delete(event);
    this.now = Math.max(this.now, event.at);
    this.events++;
    await event.run();
    await this.flush();
  }

  async flush(): Promise<void> {
    await drain();
    await this.afterEvent();
  }

  async runFor(ms: number): Promise<void> {
    // Let pending work schedule its next event before the clock can jump past it.
    await this.flush();
    const until = this.now + ms;
    for (let next = this.next(); next && next.at <= until; next = this.next()) await this.run(next);
    this.now = until;
  }

  /** Runs until nothing is left to happen. */
  async runOut(events: number, ms: number): Promise<void> {
    await this.flush();
    const until = this.now + ms;
    for (let next = this.next(); next; next = this.next()) {
      if (events-- <= 0 || next.at > until) throw new Wrong("the copy never comes to rest: it is still asking or writing with nothing left to do");
      await this.run(next);
    }
  }

  /** Makes the server's code read this clock and these dice for as long as `play` runs. */
  async inside<T>(play: () => Promise<T>): Promise<T> {
    const now = () => this.now;
    class SimDate extends RealDate {
      constructor(...args: [] | [number | string | Date]) { super(...(args.length ? args : [now()]) as [number]); }
      static now() { return now(); }
    }
    globalThis.Date = SimDate as DateConstructor;
    Math.random = () => this.random();
    // convex-test runs scheduled functions on timers. Here they wait until a step runs them, or never run.
    globalThis.setTimeout = ((run: () => void, ms = 0) => { this.scheduled.push({ at: this.now + ms, run }); return 0; }) as unknown as typeof setTimeout;
    try {
      return await play();
    } finally {
      globalThis.Date = RealDate;
      Math.random = realRandom;
      globalThis.setTimeout = realTimeout;
    }
  }
}

/** What a test found wrong. Anything else that is thrown is a crash in the copy, which is wrong too. */
export class Wrong extends Error {}

/* ---------------------------------------------------------------- the cipher */

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEAD = 8;

function checksum(bytes: Uint8Array, from: number): number {
  let hash = 0x811c9dc5;
  for (let i = from; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i]!, 0x01000193);
  return hash >>> 0;
}

/** Readable, but it notices a changed byte and never seals the same bytes the same way twice, as AES-GCM does. */
export function simCipher(sim: Sim, slow: boolean): DeviceCipher {
  const pause = () => slow && sim.random() < 0.3 ? new Promise<void>((resolve) => { sim.after(sim.random() * 4, resolve); }) : null;
  return {
    seal: async (bytes) => {
      await pause();
      const out = new Uint8Array(HEAD + bytes.length);
      out.set(bytes, HEAD);
      const view = new DataView(out.buffer);
      view.setUint32(4, Math.floor(sim.random() * 0xffffffff));
      view.setUint32(0, checksum(out, 4));
      return out;
    },
    open: async (bytes) => {
      await pause();
      if (bytes.length < HEAD || new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) !== checksum(bytes, 4)) throw new Error("The record was changed");
      return bytes.slice(HEAD);
    },
  };
}

/** A sealed record as it was before sealing, and one sealed the same way. For tests that look at the disk or damage it. */
export const readRecord = (bytes: Uint8Array): unknown => JSON.parse(decoder.decode(bytes.subarray(HEAD)));
export function writeRecord(value: unknown): Uint8Array {
  const text = encoder.encode(JSON.stringify(value));
  const out = new Uint8Array(HEAD + text.length);
  out.set(text, HEAD);
  new DataView(out.buffer).setUint32(0, checksum(out, 4));
  return out;
}

/* ---------------------------------------------------------------- the disk */

const at = (store: string, key: string) => `${store}\n${key}`;
const same = (a: Uint8Array | null, b: Uint8Array | null) =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((byte, i) => byte === b[i]));

/** One disk, shared by every window. It holds what survives a crash. */
export class Disk {
  readonly data = new Map<string, Uint8Array>();
  readFailed = false;

  /** Which records one store holds. One may be damaged and not read since, so they are not opened here. */
  keys(store: string): string[] {
    return [...this.data.keys()].filter((key) => key.startsWith(`${store}\n`)).map((key) => key.slice(store.length + 1));
  }
}

/**
 * One window's way to the disk. What it asks for happens in order, each at its own moment, and the answer comes back
 * later still, reads not always in order, so other windows get in between. After `crash` nothing more is heard, though what was on its way to the
 * disk may still land, as it does when a page dies.
 */
export class DiskView {
  /** The disk has no room. */
  full = false;
  /** How many more reads fail. */
  failing = 0;
  /** How often anything asked of the disk fails, each on its own: a large read can fail where a small one goes through. */
  shaky = 0;
  /** Milliseconds an operation can take. */
  slowness = 2;
  clears = 0;
  /** Writes this window was told had failed. What it shows from then on is ahead of the disk. */
  refused = 0;
  private dead = false;
  private free = 0;
  private landing: { cancel: () => void; perform: () => void; writes: boolean }[] = [];

  constructor(private readonly sim: Sim, private readonly disk: Disk) {}

  private do<T>(writes: boolean, perform: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.dead) return;
      const { sim } = this;
      this.free = Math.max(this.free, sim.now) + sim.random() * this.slowness;
      const run = () => {
        this.landing = this.landing.filter((one) => one !== waiting);
        let answer: () => void;
        try {
          if (this.shaky > 0 && !this.dead && sim.random() < this.shaky) {
            if (writes) this.refused++;
            else this.disk.readFailed = true;
            throw new Error(writes ? "The disk could not be written" : "The disk could not be read");
          }
          const value = perform();
          answer = () => resolve(value);
        } catch (error) {
          answer = () => reject(error as Error);
        }
        if (this.dead) return;
        if (sim.random() < 0.6) return answer();
        // What was read still has to be brought over and unsealed, so an old answer can come after a newer one.
        if (!writes) return void sim.after(sim.random() * this.slowness * 3, () => { if (!this.dead) answer(); });
        this.free += sim.random() * this.slowness;
        sim.after(this.free - sim.now, () => { if (!this.dead) answer(); });
      };
      const waiting = { cancel: sim.after(this.free - sim.now, run), perform: writes ? run : () => {}, writes };
      this.landing.push(waiting);
    });
  }

  private read<T>(from: () => T): Promise<T> {
    return this.do(false, () => {
      if (this.failing > 0) {
        this.failing--;
        this.disk.readFailed = true;
        throw new Error("The disk could not be read");
      }
      return from();
    });
  }

  /** Something this window wrote is on its way to the disk. */
  writing(): boolean {
    return this.landing.some(({ writes }) => writes);
  }

  crash(): void {
    this.dead = true;
    let lands = true;
    for (const { cancel, perform } of this.landing.splice(0)) {
      cancel();
      lands &&= this.sim.random() < 0.5;
      if (lands) perform();
    }
  }

  readonly storage: DeviceStorage = {
    get: (store, key) => this.read(() => this.disk.data.get(at(store, key)) ?? null),
    entries: (store) => this.read(() => [...this.disk.data].filter(([key]) => key.startsWith(`${store}\n`)).map(([key, value]) => [key.slice(store.length + 1), value])),
    commit: (writes: readonly StoredWrite[], only?: StoredWrite) => this.do(true, () => {
      const { data } = this.disk;
      if (only && !same(data.get(at(only.store, only.key)) ?? null, only.value)) return false;
      if (this.full) {
        this.refused++;
        throw new Error("QuotaExceededError");
      }
      for (const { store, key, value } of writes) if (value) data.set(at(store, key), value); else data.delete(at(store, key));
      return true;
    }),
    clear: () => this.do(true, () => {
      this.clears++;
      this.disk.data.clear();
    }),
    // The copy may not count on hearing from another window, so here it never does.
    tellOthers: () => {},
    onOthers: () => () => {},
  };
}

/* ---------------------------------------------------------------- the connection */

/** What answers a window's reads and writes: the real functions, one call at one moment. */
export interface Backend {
  query(name: string, args: Record<string, unknown>): Promise<unknown>;
  mutate(name: string, args: Record<string, unknown>): Promise<unknown>;
}

interface Watch { name: string; args: Record<string, unknown>; onValue: (value: unknown) => void; onError: (error: Error) => void; sent: string | null; asked: boolean }

/**
 * One window's connection. Every message takes its own time, so answers overtake each other. With `hostile`, live
 * answers also come late, twice and out of order. A read fails when the connection drops. What the user did waits and
 * is sent once, as Convex does it.
 */
export class Net {
  up = true;
  hostile = false;
  denied = false;
  /** How many more reads the server fails, as it does while it deploys. */
  failing = 0;
  slowness = 60;
  readonly calls = { fill: 0, follow: 0 };
  private dead = false;
  private next = 0;
  private readonly watches = new Map<number, Watch>();
  private readonly listeners = new Set<() => void>();
  private readonly reads = new Map<number, (error: Error) => void>();
  private readonly doing: { send: () => void }[] = [];

  constructor(private readonly sim: Sim, private readonly backend: Backend) {}

  private trip(run: () => void | Promise<void>, times = 1): void {
    this.sim.after(this.sim.random() * this.slowness * times, async () => { if (!this.dead) await run(); });
  }

  private readonly query = (name: string, args: Record<string, unknown>): Promise<unknown> => {
    if (!this.up) return Promise.reject(new Error("Not connected"));
    return new Promise((resolve, reject) => {
      const id = this.next++;
      this.reads.set(id, reject);
      const answer = (tell: () => void) => this.trip(() => { if (this.reads.delete(id)) tell(); });
      this.trip(async () => {
        if (!this.reads.has(id)) return;
        if (this.denied) return answer(() => reject(new Error("Unauthorized")));
        if (this.failing > 0) {
          this.failing--;
          return answer(() => reject(new Error("Server Error")));
        }
        if (name === "comma/copy:fill") this.calls.fill++;
        else this.calls.follow++;
        const value = await this.backend.query(name, args);
        answer(() => resolve(value));
      });
    });
  };

  readonly server: DeviceServer = {
    query: this.query,
    watch: (name, args, onValue, onError) => {
      const id = this.next++;
      this.watches.set(id, { name, args, onValue, onError, sent: null, asked: false });
      this.look(id);
      return () => { this.watches.delete(id); };
    },
    mutate: (name, args) => new Promise((resolve, reject) => {
      let done: (() => void) | null = null;
      const one = {
        send: () => this.trip(async () => {
          if (!this.up) return;
          if (!done) {
            const outcome = await this.backend.mutate(name, args).then((value) => () => resolve(value), (error: Error) => () => reject(error));
            done = () => { this.doing.splice(this.doing.indexOf(one), 1); outcome(); };
          }
          this.trip(() => { if (this.up && this.doing.includes(one)) done!(); });
        }),
      };
      this.doing.push(one);
      if (this.up) one.send();
    }),
    connected: () => this.up,
    onConnection: (run) => { this.listeners.add(run); return () => { this.listeners.delete(run); }; },
  };

  /** Reads a live query again and sends what it says if that is news. */
  private look(id: number): void {
    const watch = this.watches.get(id);
    if (!watch || watch.asked || !this.up) return;
    watch.asked = true;
    this.trip(async () => {
      watch.asked = false;
      if (!this.up || !this.watches.has(id)) return;
      const failed = this.denied ? "Unauthorized" : this.failing > 0 ? "Server Error" : null;
      if (failed) {
        if (!this.denied) this.failing--;
        return this.trip(() => { this.watches.get(id)?.onError(new Error(failed)); });
      }
      const value = await this.backend.query(watch.name, watch.args);
      const text = JSON.stringify(value);
      if (text === watch.sent) return;
      watch.sent = text;
      const { random } = this.sim;
      // One that comes late may come when nobody watches any more, as when it was already on its way.
      const give = () => { if (this.up && (this.hostile || this.watches.has(id))) watch.onValue(JSON.parse(text)); };
      this.trip(give, this.hostile && random() < 0.3 ? 40 : 1);
      if (this.hostile && random() < 0.3) this.trip(give, 40);
    });
  }

  /** Something changed on the server. */
  changed(): void {
    for (const id of this.watches.keys()) this.look(id);
  }

  set(up: boolean): void {
    if (this.up === up || this.dead) return;
    this.up = up;
    for (const watch of this.watches.values()) { watch.sent = null; watch.asked = false; }
    for (const run of [...this.listeners]) run();
    if (up) {
      this.changed();
      for (const one of this.doing) one.send();
      return;
    }
    for (const reject of this.reads.values()) reject(new Error("The connection dropped"));
    this.reads.clear();
  }

  close(): void {
    this.dead = true;
    this.watches.clear();
  }
}
