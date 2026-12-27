import { expect, test } from "bun:test";

import { initialIndex } from "./dropdown-model";

test("opening highlights the current value, falling back to the first option", () => {
  expect(initialIndex(["off", "on-demand", "auto"], "auto")).toBe(2);
  expect(initialIndex(["off", "on-demand"], "missing")).toBe(0);
});
