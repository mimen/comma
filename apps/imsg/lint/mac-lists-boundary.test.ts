import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "./mac-lists-boundary.js";

const IMSG_DIR = join(import.meta.dir, "..");
const MAC_LISTS_DIR = join(IMSG_DIR, "client/src/components/mac-lists");

describe("mac-lists-boundary oxlint rule (Criterion 14 oneapp)", () => {
  test("passes all clean Mac list drawing files", () => {
    const result = spawnSync("bunx", ["oxlint", "client/src/components/mac-lists"], {
      cwd: IMSG_DIR,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
  });

  test("rejects planted business logic imports and domain calls under client/src/components/mac-lists/", () => {
    const probePath = join(MAC_LISTS_DIR, "__boundary_probe__.ts");
    const badSource = [
      'import { matchesFilters, computeCounts } from "@shared/chat-state";',
      'import { deriveInboxModel } from "@/lib/inbox-model";',
      'import { planToday } from "@/lib/today";',
      'import { hasEveryWord } from "@/lib/conversation-search";',
      'import { sortThread } from "@/lib/message-window";',
      'import { formatDayDivider, sameDay } from "@/lib/format";',
      "export const bad = [matchesFilters, computeCounts, deriveInboxModel, planToday, hasEveryWord, sortThread, formatDayDivider, sameDay];",
    ].join("\n");

    writeFileSync(probePath, badSource, "utf8");
    try {
      const result = spawnSync("bunx", ["oxlint", "client/src/components/mac-lists/__boundary_probe__.ts"], {
        cwd: IMSG_DIR,
        encoding: "utf8",
      });
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain("mac-lists-boundary(no-business-logic)");
      expect(output).toContain("@shared/chat-state");
      expect(output).toContain("@/lib/inbox-model");
      expect(output).toContain("@/lib/today");
      expect(output).toContain("@/lib/conversation-search");
      expect(output).toContain("@/lib/message-window");
      expect(output).toContain("formatDayDivider");
      expect(output).toContain("sameDay");
    } finally {
      unlinkSync(probePath);
    }
  });

  test("only the conversation list and the message list may use Mac list code", () => {
    const from = (filename: string, source: string) => {
      const reported: unknown[] = [];
      const visitor = plugin.rules["only-two-lists"].create({ filename, report: (entry: unknown) => reported.push(entry) });
      visitor.ImportDeclaration?.({ source: { value: source } });
      return reported.length;
    };
    const list = "./mac-lists/mac-conversation-list";
    expect(["search-content", "composer", "mail-workspace"].map((name) => from(`client/src/components/${name}.tsx`, list))).toEqual([1, 1, 1]);
    expect(from("client/src/lib/anything.ts", "@/components/mac-lists/virtual-window")).toBe(1);
    expect(["conversation-list-pane", "thread-view", "bubble"].map((name) => from(`client/src/components/${name}.tsx`, list))).toEqual([0, 0, 0]);
    expect(from("client/src/components/search-content.tsx", "react-native")).toBe(0);
    const result = spawnSync("bunx", ["oxlint", "client/src"], { cwd: IMSG_DIR, encoding: "utf8" });
    expect(result.stdout).not.toContain("only-two-lists");
    expect(result.stdout).not.toContain("one-shared-list");
  });

  test("the toolkit's list is taken from one place, so it keeps a file of its own", () => {
    const probe = join(IMSG_DIR, "client/src/components/__list_probe__.tsx");
    writeFileSync(probe, [
      'import { FlatList, type SectionList, View } from "react-native";',
      'export { VirtualizedList } from "react-native";',
      'export const again = () => import("./toolkit-list.web");',
      "export const used = [FlatList, View] as [typeof FlatList, typeof View, SectionList?];",
    ].join("\n"), "utf8");
    try {
      // JSON, because oxlint's text differs between a terminal, a pipe and GitHub Actions.
      const { stdout } = spawnSync("bunx", ["oxlint", "--format=json", "client/src/components/__list_probe__.tsx"], { cwd: IMSG_DIR, encoding: "utf8" });
      const { diagnostics } = JSON.parse(stdout) as { diagnostics: Array<{ code: string; message: string }> };
      const named = diagnostics.filter((found) => found.code === "mac-lists-boundary(one-shared-list)").map((found) => found.message.match(/, not `([^`]+)`/)?.[1]);
      expect(named.sort()).toEqual(["./toolkit-list.web", "FlatList", "VirtualizedList"]);
    } finally {
      unlinkSync(probe);
    }
  });

  test("plugin visitor reports forbidden symbols and ignores clean drawing helpers", () => {
    const reported: Array<{ messageId: string; data?: Record<string, string> }> = [];
    const visitor = plugin.rules["no-business-logic"].create({
      filename: "client/src/components/mac-lists/sample.tsx",
      report: (entry: { messageId: string; data?: Record<string, string> }) => reported.push(entry),
    });

    // Clean import: allowed
    visitor.ImportDeclaration({
      source: { value: "./virtual-window" },
      specifiers: [{ type: "ImportSpecifier", imported: { type: "Identifier", name: "computeOffsets" }, local: { name: "computeOffsets" } }],
    });
    expect(reported).toHaveLength(0);

    // Forbidden call: rejected
    visitor.CallExpression({ callee: { type: "Identifier", name: "computeCounts" } });
    expect(reported).toMatchObject([{ messageId: "forbiddenSymbol", data: { name: "computeCounts" } }]);
  });
});
