/** For device-copy-faults.ts: the repo's own Vitest setup, with the changes PLANT names made in memory. */
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { mergeConfig } from "vitest/config";

import base from "../vitest.config.ts";

import type { Change } from "./device-copy-plant";

const root = join(fileURLToPath(import.meta.url), "../..");
const changes = JSON.parse(process.env.PLANT ?? "[]") as Change[];

// Vitest keeps transformed files between runs. A planted one must be neither read from there nor left there.
export default mergeConfig(base, { root, test: { fsModuleCache: false }, plugins: [{
  name: "plant",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    let contents = code;
    for (const { file, from, to, at } of changes) {
      if (id.split("?")[0] !== join(root, file)) continue;
      const where = at ?? contents.indexOf(from);
      if (where < 0 || !contents.startsWith(from, where) || (at === undefined && contents.includes(from, where + 1))) throw new Error(`Cannot plant ${JSON.stringify(from)}`);
      contents = contents.slice(0, where) + to + contents.slice(where + from.length);
    }
    return contents === code ? null : { code: contents, map: null };
  },
}] });
