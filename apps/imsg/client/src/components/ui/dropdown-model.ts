/** Opening highlights the current value, or the first option when nothing matches. */
export function initialIndex<T>(values: readonly T[], current: T): number {
  return Math.max(values.indexOf(current), 0);
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
