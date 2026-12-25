import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createElement, memo, useEffect, useEffectEvent, version } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";

/**
 * React 19.2.3 never updates a `useEffectEvent` inside a component that `memo(...)` or `forwardRef(...)` holds directly.
 * It keeps the values of the first draw for good, and nothing says so: the composer's reply suggestions arrived and were
 * filed under an old message. A plain component inside the memoised one is not affected.
 */
const SRC = join(import.meta.dir, "..");

interface Source {
  /** Local name to where it comes from. */
  readonly imports: ReadonlyMap<string, { readonly from: string; readonly name: string }>;
  readonly functions: ReadonlyMap<string, ts.Node>;
  /** What each `memo(...)` or `forwardRef(...)` holds: a name, or the function written there. */
  readonly held: ReadonlyArray<{ readonly line: number; readonly component: ts.Expression }>;
}

const isFunction = (node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

function parse(path: string, text: string): Source {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const imports = new Map<string, { from: string; name: string }>();
  const functions = new Map<string, ts.Node>();
  const held: Array<{ line: number; component: ts.Expression }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const item of named.elements) imports.set(item.name.text, { from: node.moduleSpecifier.text, name: (item.propertyName ?? item.name).text });
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name) functions.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFunction(node.initializer)) functions.set(node.name.text, node.initializer);
    if (ts.isCallExpression(node) && node.arguments[0]) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
      // `memo` with a comparison of its own keeps a plain component inside, so only the short form is affected.
      if (callee === "forwardRef" || (callee === "memo" && node.arguments.length === 1)) {
        held.push({ line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1, component: node.arguments[0] });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { imports, functions, held };
}

/** The components in `sources` that would keep an effect event's first values, each with the hooks that lead to it. */
function stuck(sources: ReadonlyMap<string, Source>): string[] {
  const find = (from: string, specifier: string): string | undefined => {
    // Metro serves the web build its own Reanimated.
    const base = specifier === "react-native-reanimated" ? "lib/reanimated"
      : specifier.startsWith("@/") ? specifier.slice(2) : specifier.startsWith(".") ? join(dirname(from), specifier) : null;
    return base === null ? undefined : [".web.tsx", ".web.ts", ".tsx", ".ts", "/index.tsx", "/index.ts"].map((end) => base + end).find((path) => sources.has(path));
  };
  const trail = (path: string, node: ts.Node, seen: Set<ts.Node>): string[] | null => {
    if (seen.has(node)) return null;
    seen.add(node);
    let found: string[] | null = null;
    const visit = (child: ts.Node): void => {
      if (found) return;
      if (ts.isCallExpression(child)) {
        const name = ts.isPropertyAccessExpression(child.expression) ? child.expression.name.text : ts.isIdentifier(child.expression) ? child.expression.text : "";
        if (/^use[A-Z]/.test(name)) {
          const next = follow(path, name, seen);
          if (next) found = [name, ...next];
        }
      }
      ts.forEachChild(child, visit);
    };
    ts.forEachChild(node, visit);
    return found;
  };
  const follow = (path: string, name: string, seen: Set<ts.Node>): string[] | null => {
    const source = sources.get(path)!;
    const local = source.functions.get(name);
    if (local) return trail(path, local, seen);
    const imported = source.imports.get(name);
    if ((imported?.name ?? name) === "useEffectEvent") return [];
    const target = imported && find(path, imported.from);
    return imported && target ? follow(target, imported.name, seen) : null;
  };
  return [...sources].flatMap(([path, source]) => source.held.flatMap(({ line, component }) => {
    const hooks = ts.isIdentifier(component) ? follow(path, component.text, new Set()) : isFunction(component) ? trail(path, component, new Set()) : null;
    return hooks ? [`${path}:${line} ${ts.isIdentifier(component) ? component.text : "component"} > ${hooks.join(" > ")}`] : [];
  }));
}

test("no memoised component holds an effect event itself", () => {
  const sources = new Map<string, Source>();
  for (const entry of readdirSync(SRC, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.|\.d\.ts$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    sources.set(relative(SRC, path), parse(path, readFileSync(path, "utf8")));
  }
  expect(sources.size).toBeGreaterThan(100);
  // To fix one, memoise a plain component that draws it: memo(function Steady(props) { return <Inner {...props} />; }).
  expect(stuck(sources)).toEqual([]);
});

test("the check follows hooks through other files, and leaves a plain component inside alone", () => {
  const sources = new Map(Object.entries({
    "a.tsx": `import { useLatest } from "@/hooks/use-latest"; function Inner() { useLatest(); return null; }
      const Stuck = memo(Inner); const Written = React.forwardRef(function Written() { useLatest(); return null; });
      const Compared = memo(Inner, same); const Steady = memo(function Steady(props) { return <Inner {...props} />; });`,
    "hooks/use-latest.ts": `import { useEffectEvent as latest, useEffectEvent } from "react"; export const useLatest = () => useEffectEvent(() => undefined);`,
  }).map(([path, text]) => [path, parse(path, text)]));
  expect(stuck(sources)).toEqual(["a.tsx:2 Inner > useLatest > useEffectEvent", "a.tsx:2 component > useLatest > useEffectEvent"]);
});

/** When this fails after an upgrade, React has fixed it: delete this file, and let `memo` hold the composer directly. */
test(`React ${version} still keeps an effect event's first values inside memo`, async () => {
  const globals = { window: globalThis.window, document: globalThis.document };
  const dom = new JSDOM();
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  const read = new Map<string, number>();
  function Reader({ name, value }: { readonly name: string; readonly value: number }) {
    const see = useEffectEvent(() => { read.set(name, value); });
    useEffect(() => { see(); }, [value]);
    return null;
  }
  const Held = memo(Reader);
  const Steady = memo(function Steady(props: { readonly name: string; readonly value: number }) { return createElement(Reader, props); });
  const root = createRoot(dom.window.document.createElement("div"));
  try {
    for (const value of [1, 2]) {
      root.render([createElement(Held, { key: "held", name: "held", value }), createElement(Steady, { key: "steady", name: "steady", value })]);
      while (read.get("steady") !== value) await Bun.sleep(5);
    }
    await Bun.sleep(20);
    expect(Object.fromEntries(read)).toEqual({ held: 1, steady: 2 });
  } finally {
    root.unmount();
    await Bun.sleep(0);
    Object.assign(globalThis, globals);
  }
});
