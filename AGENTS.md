# master-db

Milad's Convex backend and Comma, the messages app in `apps/imsg`. [PROJECT.md](PROJECT.md) maps the components. This repo is public, so never commit real messages, names or numbers.

## Where the work is

| Path | What it is |
|---|---|
| `apps/imsg/` | Comma: Bun/Hono server, Expo client, Tauri desktop shell. Read its [AGENTS.md](apps/imsg/AGENTS.md) first |
| `convex/comma/`, `convex/identity/`, `convex/beeper/`, `convex/saved/` | Live Convex functions |
| `convex/todoist/`, `convex/routines/`, `convex/dashboard/` | Retired December 2026. Functions that call `retiredByReap22` throw on purpose. Don't extend, repair or run them |
| `app/` | The old dashboard on top of those retired functions |

## Commands

```bash
bun run setup       # fresh clone or worktree: every bun.lock package, plus schema-only Convex types
bun run typecheck && bun run lint && bun run test   # all three pass before any commit
bunx convex dev --once   # after adding, renaming or deleting an exported function
```

- Use `bun run test`, never bare `bun test`, which mixes the Vitest and Bun suites and fails.
- Use Bun only: `bunx`, never `npm` or `npx`.

## Before you say it works

1. Run `~/Documents/milad-vault/ClaudeConfig/bin/proof run` for pages or `proof job <name>` for backend work ([verify](.claude/skills/verify/SKILL.md)).
2. In a PR, fill every heading of the [template](.github/pull_request_template.md). `proof pr` uploads the pictures.

## Code rules

- No `any`. Take Convex types from `_generated`, never from a hand-written interface. Prefer named exports.
- Call outside services from actions, through the official SDK, and store results with an internal mutation.
- A mutation that stores outside data skips anything older than what it holds.
- Every new query and mutation gets a `feature.test.ts` beside it that tests its logic.
- Schemas live in `convex/schema/<service>/<table>.ts`.
- Todoist's API numbers priority backwards: 4 is P1. A person's `priority` in `convex/schema/identity/people.ts` is not inverted.
