import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";

/** Channels whose messages arrive when `turn` runs, until the browser lets the ones made so far die. */
class Channel {
  static made: Channel[] = [];
  static queue: Channel[] = [];
  dead = false;
  port1: { onmessage: (() => void) | null; close: () => void } = { onmessage: null, close: () => { this.port1.onmessage = null; } };
  port2 = { postMessage: () => { if (!this.dead) Channel.queue.push(this); } };
  constructor() { Channel.made.push(this); }
}
const turn = () => { for (const channel of Channel.queue.splice(0)) channel.port1.onmessage?.(); };
const real = globalThis.MessageChannel;
let wakeSoon: (run: () => void) => void;

beforeEach(async () => {
  jest.useFakeTimers();
  Channel.made = [];
  Channel.queue = [];
  Object.assign(globalThis, { MessageChannel: Channel });
  ({ wakeSoon } = await import(`./wake-soon?${Math.random()}`) as typeof import("./wake-soon"));
});
afterEach(() => {
  jest.useRealTimers();
  Object.assign(globalThis, { MessageChannel: real });
  mock.restore();
});

test("what is asked for runs with the next message, once, and always over the same channel", () => {
  let ran = 0;
  for (let i = 1; i <= 50; i++) {
    wakeSoon(() => { ran++; });
    expect(ran).toBe(i - 1);
    turn();
    jest.advanceTimersByTime(30);
    expect(ran).toBe(i);
  }
  expect(Channel.made).toHaveLength(1);
});

test("nothing is left ticking once nobody waits", () => {
  wakeSoon(() => undefined);
  turn();
  jest.advanceTimersByTime(1000);
  expect(jest.getTimerCount()).toBe(0);
});

test("when the channel died, what waits still runs within 200 ms, and from then on over a new channel at once", () => {
  let ran = 0;
  wakeSoon(() => { ran++; });
  turn();
  jest.advanceTimersByTime(60);
  Channel.made[0]!.dead = true;
  wakeSoon(() => { ran++; });
  turn();
  expect(ran).toBe(1);
  jest.advanceTimersByTime(200);
  expect(ran).toBe(2);
  wakeSoon(() => { ran++; });
  turn();
  expect({ ran, channels: Channel.made.length }).toEqual({ ran: 3, channels: 2 });
});

test("work that asks for more while it runs goes on after its channel died, and after the next one did", () => {
  let left = 6;
  const work = () => { if (--left > 0) wakeSoon(work); };
  wakeSoon(work);
  for (let i = 0; i < 12 && left > 0; i++) {
    if (i === 1 || i === 4) for (const channel of Channel.made) channel.dead = true;
    turn();
    jest.advanceTimersByTime(110);
  }
  expect(left).toBe(0);
});

test("a message that was only late, because the page was busy, runs nothing a second time", () => {
  let ran = 0;
  wakeSoon(() => { ran++; });
  jest.advanceTimersByTime(200);
  expect(ran).toBe(1);
  turn();
  expect(ran).toBe(1);
});
