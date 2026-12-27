/** Preloaded by device-copy-faults.ts: changes source files as they are loaded, in memory only. PLANT names a list of changes. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { plugin } from "bun";

export interface Change { file: string; from: string; to: string; at?: number }

const changes = JSON.parse(process.env.PLANT ?? "[]") as Change[];
const root = join(import.meta.dir, "..");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

for (const file of new Set(changes.map((change) => change.file))) {
  plugin({ name: `plant in ${file}`, setup(build) {
    build.onLoad({ filter: new RegExp(`${escaped(join(root, file))}$`) }, ({ path }) => {
      let contents = readFileSync(path, "utf8");
      for (const { from, to, at } of changes.filter((change) => change.file === file)) {
        const where = at ?? contents.indexOf(from);
        // A fault that no longer fits the code would pass for one that nobody noticed.
        if (where < 0 || !contents.startsWith(from, where) || (at === undefined && contents.includes(from, where + 1))) {
          console.log("CANNOT PLANT", JSON.stringify(from));
          process.exit(3);
        }
        contents = contents.slice(0, where) + to + contents.slice(where + from.length);
      }
      return { contents, loader: "ts" };
    });
  } });
}
