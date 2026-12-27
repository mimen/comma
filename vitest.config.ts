import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/cypress/**',
      '**/.{idea,git,cache,output,temp}/**',
      '**/.worktrees/**',
      // Bun suites: apps/imsg runs under `bun test` (`test:bun`), and .claude/ holds agent worktrees and skill scripts.
      'apps/**',
      '.claude/**',
      '**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build}.config.*',
      'convex/testModules.test.ts', // Exclude testModules file - uses Vite-specific import.meta.glob
      // The contract tests drive the imsg bridge and agent runner, which need Bun; CI runs them with `bun test`.
      'convex/comma/bridgeContract.test.ts',
      'convex/comma/agentContract.test.ts',
    ],
  },
});
