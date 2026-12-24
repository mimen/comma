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
