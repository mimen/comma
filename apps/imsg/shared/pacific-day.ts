/** The day on the wall in Los Angeles, where the user lives: what "today" means on every device and server. */

export type DayKey = string & { readonly __brand: "DayKey" };

export const PACIFIC_TIME_ZONE = "America/Los_Angeles";

const wallClock = new Intl.DateTimeFormat("en-US", {
  timeZone: PACIFIC_TIME_ZONE,
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
  hourCycle: "h23",
});

function wall(at: number): { year: number; month: number; day: number; utc: number } {
  const parts = Object.fromEntries(wallClock.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  const { year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0 } = parts;
  return { year, month, day, utc: Date.UTC(year, month - 1, day, hour, minute, second) };
}

/** The LA calendar day containing `now` and its local midnight. DST changes at 2 AM, so midnight is never ambiguous. */
export function todayWindow(now: number): { day: DayKey; start: number } {
  const { year, month, day } = wall(now);
  const guess = Date.UTC(year, month - 1, day);
  const offset = (at: number) => wall(at).utc - Math.floor(at / 1000) * 1000;
  const start = guess - offset(guess - offset(guess));
  const key = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { day: key as DayKey, start };
}
