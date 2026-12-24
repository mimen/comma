/** The iPhone runs the copy from Metro's bundle, and Metro finds only files in the folders its config names. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import metro from "../../metro.config.js";

const CLIENT = resolve(import.meta.dir, "../..");
const REPO = resolve(CLIENT, "../../..");
const FOLDERS = [CLIENT, ...metro.watchFolders];
const ALIASES: [string, string][] = [["@/", join(CLIENT, "src/")], ["@shared/", resolve(CLIENT, "../shared") + "/"]];
/** Types leave nothing behind, so they don't count. */
const IMPORTS = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[^;"']*?\sfrom\s+)?["']([^"']+)["']|\bimport\(["']([^"']+)["']\)/g;

function fileOf(from: string, name: string): string | null {
  const alias = ALIASES.find(([prefix]) => name.startsWith(prefix));
  if (!alias && !name.startsWith(".")) return null;
  const path = alias ? alias[1] + name.slice(alias[0].length) : resolve(dirname(from), name);
  return [".native.ts", ".native.tsx", ".ts", ".tsx", "/index.ts", ""].map((end) => path + end).find((file) => existsSync(file)) ?? null;
}

test("Metro can reach every file and package the iPhone's copy is made of", () => {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, still, later] of readFileSync(file, "utf8").matchAll(IMPORTS)) {
      const name = (still ?? later)!;
      const next = fileOf(file, name);
      if (next && /\.tsx?$/.test(next)) walk(next);
      // Convex's code finds its packages in the repo's own node_modules, where Metro doesn't look.
      const pack = name.split("/").slice(0, name.startsWith("@") ? 2 : 1).join("/");
      if (!next && !file.startsWith(CLIENT)) packages.add(pack);
    }
  };
  walk(join(import.meta.dir, "boot.native.ts"));
  expect(seen).toContain(join(REPO, "convex/comma/views.ts"));
  expect([...seen].filter((file) => !FOLDERS.some((folder) => file.startsWith(folder + "/"))).map((file) => relative(REPO, file))).toEqual([]);
  // The same version on both sides: one of them decides which numbers are phone numbers, and so which conversation is whose.
  const versionIn = (root: string, name: string) => {
    const file = join(root, "node_modules", name, "package.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version : "missing";
  };
  expect([...packages].map((name) => `${name} ${versionIn(CLIENT, name)}`)).toEqual([...packages].map((name) => `${name} ${versionIn(REPO, name)}`));
});
