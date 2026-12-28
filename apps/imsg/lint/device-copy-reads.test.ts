import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const IMSG_DIR = resolve(import.meta.dir, "..");
const PLUGIN_PATH = resolve(import.meta.dir, "device-copy-reads.js");

function runOxlint(filePath: string, configPath: string) {
  const proc = Bun.spawnSync(["bunx", "oxlint", "-c", configPath, filePath], {
    cwd: IMSG_DIR,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    output: new TextDecoder().decode(proc.stdout) + new TextDecoder().decode(proc.stderr),
  };
}

describe("device-copy-reads oxlint rule", () => {
  test("fails on disallowed screen reads and passes on clean screen code", () => {
    const dir = mkdtempSync(join(tmpdir(), "comma-oxlint-reads-"));
    try {
      const configPath = join(dir, ".oxlintrc.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          jsPlugins: [PLUGIN_PATH],
          rules: { "device-copy-reads/no-direct-convex-reads": "error" },
        }),
      );

      const screenDir = join(dir, "client/src/components");
      mkdirSync(screenDir, { recursive: true });

      const badScreen = join(screenDir, "bad-screen.tsx");
      writeFileSync(
        badScreen,
        `import { useQuery } from "convex/react";
import { commaApi } from "@/lib/convex-api";
import { messageWindow } from "@/lib/history-api";
export function BadScreen({ id }: { id: string }) {
  const a = useQuery(commaApi.listConversations, {});
  const b = useQuery(commaApi.listMessages, { conversationId: id });
  const c = useQuery(commaApi.getConversation, { conversationId: id });
  const d = useQuery(messageWindow, { conversationId: id, around: 1 });
  return [a, b, c, d];
}
`,
      );
      const badResult = runOxlint(badScreen, configPath);
      expect(badResult.exitCode).not.toBe(0);
      expect(badResult.output).toContain("listConversations");
      expect(badResult.output).toContain("listMessages");
      expect(badResult.output).toContain("getConversation");
      expect(badResult.output).toContain("messageWindow");

      for (const path of ["hooks/use-chats.ts", "lib/convex-api.ts", "device-copy/other.ts"]) {
        const at = join(dir, "client/src", path);
        mkdirSync(join(at, ".."), { recursive: true });
        writeFileSync(at, `export const read = "comma/queries:searchMessages";
export const query = (api: Record<string, unknown>) => api["listEmailThreads"];
`);
        const forbidden = runOxlint(at, configPath);
        expect(forbidden.exitCode, path).not.toBe(0);
        expect(forbidden.output).toContain("searchMessages");
        expect(forbidden.output).toContain("listEmailThreads");
      }
      const adapter = join(dir, "client/src/device-copy/from-server.ts");
      writeFileSync(adapter, 'export const read = "comma/queries:listMessages";');
      expect(runOxlint(adapter, configPath).exitCode).toBe(0);

      const cleanScreen = join(screenDir, "clean-screen.tsx");
      writeFileSync(
        cleanScreen,
        `import { useChatDirectory, useConversation } from "@/hooks/use-chat-directory";
import type { messageWindow } from "@/lib/history-api";
export type WindowRef = typeof messageWindow;
export function CleanScreen({ id }: { id: string }) {
  const chats = useChatDirectory();
  const conv = useConversation(id as never);
  return { chats, conv };
}
`,
      );
      const cleanResult = runOxlint(cleanScreen, configPath);
      expect(cleanResult.exitCode, cleanResult.output).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("lets only the runtime ask the copy, wherever else it is tried", () => {
    const dir = mkdtempSync(join(tmpdir(), "comma-oxlint-asks-"));
    try {
      const configPath = join(dir, ".oxlintrc.json");
      writeFileSync(configPath, JSON.stringify({ jsPlugins: [PLUGIN_PATH], rules: { "device-copy-reads/no-direct-copy-asks": "error" } }));
      const file = (path: string, text: string) => {
        const at = join(dir, "client/src", path);
        mkdirSync(join(at, ".."), { recursive: true });
        writeFileSync(at, text);
        return at;
      };
      const direct = `import { getCopyLink } from "@/lib/copy-start";
export const a = () => getCopyLink()?.ask({ ask: "conversations" });
export const b = (link: { ask: (question: object) => unknown }) => link.ask({ ask: "conversations" });
`;
      for (const path of ["components/search.tsx", "device-copy/search-client.ts"]) {
        const { exitCode, output } = runOxlint(file(path, direct), configPath);
        expect(exitCode, path).not.toBe(0);
        expect(output.match(/Use `askSearch`/g), path).toHaveLength(2);
      }
      const allowed = runOxlint(file("device-copy/runtime.ts", direct), configPath);
      expect(allowed.exitCode, allowed.output).toBe(0);
      const through = runOxlint(file("components/through.tsx", `import { askSearch } from "@/lib/copy-start";
export const a = () => askSearch({ ask: "search", query: "test", count: 1 });
`), configPath);
      expect(through.exitCode, through.output).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
