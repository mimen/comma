/**
 * Whether the random histories (convex/comma/deviceCopyTruth.vitest.ts) notice when the device's copy is wrong. It plants
 * one fault at a time in the real code, in memory only, and plays histories until one fails.
 *
 *   bun scripts/device-copy-faults.ts                          the listed faults
 *   bun scripts/device-copy-faults.ts --mutants [--part 1/8]   every small change of the sync core
 *   [--seconds 40] [--workers 2] [--only <name>] [--file index.ts] [--list]
 *   --names <file>    only the changes whose names that file holds, one a line, as printed after NOT CAUGHT
 *
 * A change the histories miss is tried on the engine's own tests (convex/comma/deviceCopy.test.ts) before it counts.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import ts from "typescript";

import type { Change } from "./device-copy-plant";

const { values } = parseArgs({ options: {
  mutants: { type: "boolean", default: false }, part: { type: "string", default: "1/1" }, seconds: { type: "string", default: "40" }, workers: { type: "string", default: "2" },
  only: { type: "string" }, file: { type: "string" }, list: { type: "boolean", default: false },
  names: { type: "string" },
} });

const root = join(import.meta.dir, "..");
const CORE = "apps/imsg/client/src/device-copy/";
const INDEX = `${CORE}index.ts`;
interface Fault { name: string; changes: Change[] }
const plant = (name: string, ...changes: [file: string, from: string, to: string][]): Fault => ({ name, changes: changes.map(([file, from, to]) => ({ file, from, to })) });

/** The 20 faults the copy was designed against. Each is a mistake someone could really make. */
const LISTED: Fault[] = [
  plant("1 follows by time, so a write that lands late is skipped",
    ["convex/comma/copy.ts", "    const reached = [...after];\n", "    const reached = [...after];\n    const seenAt = Math.max(0, ...(await ctx.db.query(\"comma_copy_log\").collect()).filter((line) => line.seq <= after[line.shard]!).map((line) => line._creationTime));\n"],
    ["convex/comma/copy.ts", "        const changes = line.changes as { table: FollowedTable; id: string }[];\n", "        if (line._creationTime <= seenAt) { reached[shard] = line.seq; continue; }\n        const changes = line.changes as { table: FollowedTable; id: string }[];\n"]),
  plant("2 a deletion never reaches the device", ["convex/comma/changeLog.ts", "delete: write(\"delete\", 0),", "delete: async (...args: unknown[]) => { await (db.delete as (...args: unknown[]) => Promise<void>)(...args); },"]),
  plant("3 a sent message is shown twice, waiting and landed",
    [INDEX, "    for (const change of changes) {\n      for (const field of STORAGE_FIELDS)", "    for (const change of changes) {\n      if (change.table === \"comma_messages\" && !change.row && String(this.facts.get(change.id)?.guid).startsWith(\"temp-\")) continue;\n      for (const field of STORAGE_FIELDS)"]),
  plant("4 a removed reaction stays",
    [INDEX, "      if (change.table !== \"comma_messages\") {\n", "      if (change.table === \"comma_reactions\" && (!change.row || change.row.removed === true)) continue;\n      if (change.table !== \"comma_messages\") {\n"]),
  ...(["comma_reactions", "comma_messages"] as const).map((table, i) => plant(i === 0 ? "5 an older reaction arrives late and wins" : "6 an older edit writes over a newer one",
    [INDEX, "    if (first.version < meta.version || (first.version === meta.version && !first.refill && !reaches(first.place, meta.place))) return false;\n",
      `    if (first.version < meta.version || (first.version === meta.version && !first.refill && !reaches(first.place, meta.place))) {\n      await this.apply(first.rows.filter((change) => change.table === "${table}"), first.urls, meta);\n      return false;\n    }\n`],
    // It is refused before that too, when it was asked from a place the copy has since passed.
  )),
  plant("7 an unsent message can still be found", [INDEX, "if (row.retracted === true || associated ||", "if (associated ||"]),
  plant("8 two chats become one and the messages stay in the old one too",
    [INDEX, "if (home !== undefined && home !== row?.conversationId) (await thread(home)).delete(change.id);", "if (home !== undefined && home !== row?.conversationId && !(row && row.platform !== \"slack\")) (await thread(home)).delete(change.id);"]),
  plant("9 a Slack reply moves to its thread and stays in the channel too",
    [INDEX, "if (home !== undefined && home !== row?.conversationId) (await thread(home)).delete(change.id);", "if (home !== undefined && home !== row?.conversationId && row?.platform !== \"slack\") (await thread(home)).delete(change.id);"]),
  plant("10 a renamed person keeps the old name",
    [INDEX, "      if (change.table !== \"comma_messages\") {\n", "      if (change.table === \"people\" && this.tables.get(\"people\")!.rows.has(change.id)) continue;\n      if (change.table !== \"comma_messages\") {\n"]),
  plant("11 the place is saved before the rows",
    [INDEX, "    let done: boolean;\n    try {\n", "    let done: boolean;\n    try {\n      if (meta.filled && await this.deps.storage.commit([{ store: \"meta\", key: \"meta\", value: bytes }], { store: \"meta\", key: \"meta\", value: this.metaBytes })) this.metaBytes = bytes;\n"]),
  plant("12 the rows are saved without the place",
    [INDEX, "    let done: boolean;\n    try {\n", "    let done: boolean;\n    try {\n      if (meta.filled) await this.deps.storage.commit([...all.values()]);\n"]),
  plant("13 two windows write over each other",
    [INDEX, "value: bytes }],\n        { store: \"meta\", key: \"meta\", value: this.metaBytes });", "value: bytes }]);"]),
  plant("14 the device's clock decides what is shown", [INDEX, "    return rows.map((row) => [row._id, row]);", "    return rows.filter((row) => Number(row.dateCreated) <= this.deps.now()).map((row) => [row._id, row]);"]),
  plant("15 messages of the same moment are in the wrong order", [`${CORE}local-db.ts`, "return a._creationTime - b._creationTime ||", "return b._creationTime - a._creationTime ||"]),
  plant("16 a copy in another format is read as it is", [INDEX, "meta && meta.format === FORMAT ? meta : null", "meta"]),
  plant("17 a damaged copy counts as whole",
    [INDEX, "    if (rows.length !== count) throw new Damaged();\n", ""],
    [INDEX, "    if (value === null || value === undefined) throw new Damaged();\n    return value;", "    return (value ?? []) as T;"],
    [INDEX, "      if (!rows) {\n        this.damaged = true;\n        return;\n      }\n", "      if (!rows) return;\n"],
    [INDEX, "        if (!rows || rows.length !== count) {\n          this.damaged = true;\n          continue;\n        }\n", "        if (!rows) continue;\n"]),
  plant("18 a settle the server refused stays on screen",
    [INDEX, "    } finally {\n      if (overlay) {\n        this.overlays.delete(overlay);", "    } catch (error) {\n      if (overlay) this.overlays.add({ ...overlay });\n      throw error;\n    } finally {\n      if (overlay) {\n        this.overlays.delete(overlay);"]),
  plant("19 a gap in the log goes unsaid", [INDEX, "if (answer.version !== version || answer.refill) return null;", "if (answer.version !== version) return null;"]),
  plant("20 a copy from before the server changed is kept", [INDEX, "if (answer.version !== version || answer.refill) return null;", "if (answer.refill) return null;"]),
];

/* ---------------------------------------------------------------- small changes, one at a time */

const FLIPS: Partial<Record<ts.SyntaxKind, string[]>> = {
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: ["!=="], [ts.SyntaxKind.ExclamationEqualsEqualsToken]: ["==="],
  [ts.SyntaxKind.LessThanToken]: ["<=", ">="], [ts.SyntaxKind.LessThanEqualsToken]: ["<", ">"],
  [ts.SyntaxKind.GreaterThanToken]: [">=", "<="], [ts.SyntaxKind.GreaterThanEqualsToken]: [">", "<"],
  [ts.SyntaxKind.AmpersandAmpersandToken]: ["||"], [ts.SyntaxKind.BarBarToken]: ["&&"],
  [ts.SyntaxKind.MinusToken]: ["+"], [ts.SyntaxKind.PlusToken]: ["-"],
};

function mutantsOf(name: string): Fault[] {
  const file = `${CORE}${name}`;
  const text = readFileSync(join(root, file), "utf8");
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found: Fault[] = [];
  const add = (node: ts.Node, what: string, to: string) => {
    const at = node.getStart(source);
    const from = text.slice(at, node.end);
    const { line, character } = source.getLineAndCharacterOfPosition(at);
    found.push({ name: `${name}:${line + 1}:${character + 1} ${what}: ${from.replace(/\s+/g, " ").slice(0, 90)}`, changes: [{ file, from, to, at }] });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isBinaryExpression(node)) for (const to of FLIPS[node.operatorToken.kind] ?? []) add(node.operatorToken, `${node.operatorToken.getText(source)} becomes ${to}, in ${node.getText(source).replace(/\s+/g, " ").slice(0, 60)}`, to);
    if (ts.isAwaitExpression(node)) add(node, "not awaited", node.expression.getText(source));
    if (ts.isExpressionStatement(node)) add(node, "left out", ";");
    if (ts.isReturnStatement(node) && node.parent.kind === ts.SyntaxKind.IfStatement) add(node, "left out", ";");
    if ((ts.isContinueStatement(node) || ts.isBreakStatement(node) || ts.isThrowStatement(node)) && !ts.isCaseClause(node.parent)) add(node, "left out", ";");
    if (ts.isIfStatement(node)) { add(node.expression, "always", "true"); add(node.expression, "never", "false"); }
    if (ts.isConditionalExpression(node)) { add(node.condition, "always", "true"); add(node.condition, "never", "false"); }
    if (node.kind === ts.SyntaxKind.TrueKeyword) add(node, "becomes false", "false");
    if (node.kind === ts.SyntaxKind.FalseKeyword) add(node, "becomes true", "true");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/* ---------------------------------------------------------------- playing them */

const [part, parts] = values.part.split("/").map(Number) as [number, number];
const all = values.mutants ? [...(values.file ? [values.file] : ["index.ts", "local-db.ts", "search.ts"])].flatMap(mutantsOf) : LISTED;
const named = values.names ? readFileSync(values.names, "utf8").split("\n").map((line) => line.replace(/^NOT CAUGHT\s+/, "").replace(/\s+\(\d+ histories\)$/, "").trim()).filter(Boolean) : null;
const faults = all.filter((fault) => (!values.only || fault.name.startsWith(values.only)) && (!named || named.some((name) => fault.name.startsWith(name)))).filter((_, i) => i % parts === part - 1);
if (values.list) {
  for (const fault of faults) console.log(fault.name);
  process.exit(0);
}

const seconds = Number(values.seconds);
const survivors: string[] = [];
let caught = 0;
let broken = 0;
let byUnits = 0;

/** How long the engine's own tests may take. Set from what they take as they are, so a busy machine isn't taken for a fault. */
let unitsMayTake = 10 * 60_000;

/** A runner failure cannot establish that the tests caught a fault. */
type Units = { status: "pass" | "fail" | "broken"; detail?: string };

/** What the engine's own tests say with these changes planted. */
async function units(changes: Change[]): Promise<Units> {
  const dir = mkdtempSync(join(root, ".plant-"));
  const report = join(dir, "result.json");
  const child = Bun.spawn(["bunx", "vitest", "run", "convex/comma/deviceCopy.test.ts", "--config", "scripts/device-copy-plant.vitest.config.ts",
    "--maxWorkers=1", "--bail=1", "--reporter=json", "--outputFile", report],
    { cwd: root, env: { ...process.env, PLANT: JSON.stringify(changes), COPY_HISTORIES: "3" }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), unitsMayTake);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (child.signalCode !== null) return { status: "broken", detail: "the unit runner timed out" };
    try {
      const results = JSON.parse(readFileSync(report, "utf8")) as { success: boolean; numTotalTests: number; numFailedTests: number;
        testResults: { assertionResults: { status: string; failureMessages: string[] }[] }[] };
      if (code === 0 && results.success && results.numTotalTests > 0) return { status: "pass" };
      if (code === 1 && results.numFailedTests > 0) {
        const failure = results.testResults.flatMap(({ assertionResults }) => assertionResults).find(({ status }) => status === "failed");
        return { status: "fail", detail: failure?.failureMessages[0]?.split("\n")[0] };
      }
    } catch {
      // A missing or invalid report isn't a failing test.
    }
    return { status: "broken", detail: (err || out).trim().slice(0, 300) };
  } finally {
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function histories(changes: Change[], replay?: string) {
  const args = [join(import.meta.dir, "device-copy-truth.ts"), "--one", "--first", "--minutes", String(seconds / 60)];
  if (replay) args.push("--replay", replay);
  const child = Bun.spawn([process.execPath, "--preload", join(import.meta.dir, "device-copy-plant.ts"), ...args],
    { env: { ...process.env, PLANT: JSON.stringify(changes) }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), (seconds + 25) * 1000);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code, timedOut: child.signalCode !== null };
  } finally {
    clearTimeout(timer);
  }
}

async function tryOne(fault: Fault): Promise<void> {
  const { out, err, code, timedOut } = await histories(fault.changes);
  const failure = /^FIRST seed (\d+): (.*)$/m.exec(out);
  if (code === 1 && failure) {
    // A seed that also fails against the clean engine tells us nothing about this fault.
    const clean = await histories([], `${failure[1]}:40`);
    if (clean.code === 0 && /"histories":1,/.test(clean.out)) {
      caught++;
      if (!values.mutants) console.log(`caught      ${fault.name}   seed ${failure[1]}: ${failure[2]!.slice(0, 170)}`);
      return;
    }
  }
  const checked = code === 0 || timedOut || failure
    ? await units(fault.changes) : { status: "broken", detail: (out || err).trim().slice(0, 300) };
  if (checked.status === "fail") {
    caught++;
    byUnits++;
    if (!values.mutants) console.log(`caught      ${fault.name}   by the engine's own tests`);
  } else if (checked.status === "broken" || timedOut) {
    broken++;
    console.log(`BROKEN      ${fault.name}   ${checked.detail || "the history runner timed out"}`);
  } else {
    survivors.push(fault.name);
    const tried = failure ? "the clean engine failed the same seed" : `${/"histories":(\d+)/.exec(out)?.[1] ?? "?"} histories`;
    console.log(`NOT CAUGHT  ${fault.name}   (${tried})`);
  }
}

// If they fail as they are, every change would look caught.
const began = performance.now();
const asTheyAre = await units([]);
if (asTheyAre.status !== "pass") {
  console.log(`The engine's own tests did not pass without a fault (${asTheyAre.status}): ${asTheyAre.detail ?? ""}`);
  process.exit(2);
}
unitsMayTake = 30_000 + 3 * (performance.now() - began);
const queue = faults.values();
await Promise.all(Array.from({ length: Number(values.workers) }, async () => { for (const fault of queue) await tryOne(fault); }));
console.log(`${caught} of ${faults.length} caught (${byUnits} by the engine's own tests only), ${survivors.length} not caught, ${broken} broken`);
process.exit(survivors.length + broken ? 1 : 0);
