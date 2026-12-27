---
repo_key: master-db
aliases:
  - convex-db
  - imsg
---

# Comma

Milad's messages app and the data behind it. A Convex backend holds messages, contacts and
saved items, and Comma, a self-hosted client for iMessage, Slack and Gmail, sits on top. The
repository was called master-db until December 2026, and its Todoist mirror, routines,
dashboard web app and agent engine were all retired that month. Single user, single
operator, no external consumers.

## Components

They share a repository and a Convex deployment.

| Component | Path | What it is | Surfaces | Stack |
|---|---|---|---|---|
| Convex backend | `convex/` | Schema, functions, crons, HTTP routes. The only cloud-deployed thing. Live domains: `comma`, `identity`, `saved`. `beeper` is retired and answers with errors. | backend-data, api | ts, convex |
| imsg server | `apps/imsg/server/` | Bun and Hono API fronting BlueBubbles and serving the exported client. Runs on the Mac Mini. | api, resident | ts, hono, bun, launchd |
| imsg client | `apps/imsg/client/` | Shared Expo and React Native client for mobile and web. Its web export is served by the imsg server. | mobile, web | ts, react, react-native, expo, bun |
| imsg desktop shell | `apps/imsg/desktop/` | Native Tauri shell loading the hosted imsg web client, with its own Rust build and release path. | desktop | rust, tauri, bun |

`docs/` is documentation, and `scripts/` holds operator commands.

## How they relate

```mermaid
flowchart LR
  ac["Apple Contacts,<br/>AUF Humans"] --> C
  sl["Slack, Gmail"] --> C
  bb["BlueBubbles<br/>Mac Mini"] --> I
  I["Comma server<br/>apps/imsg/"] <-->|messages and commands| C
  C[("Convex backend<br/><comma-deployment>")] -->|subscriptions| A["Comma web, iPhone, desktop"]
```

Convex is the only shared store. The Comma server runs on the Mac Mini under launchd.

## What the components share

**One repository, three local names, and it has already caused a triple-count.** The real
checkout is `Repos/convex-db`. `Repos/master-db` is a symlink to it, and `Repos/imsg` is a
symlink to its `apps/imsg` subdirectory. The GitHub remote is `mimen/comma`; the folders keep their old names. Tracked
files also point at a stale `~/Documents/GitHub/master-db` and at the Mac Mini's own
checkout path. These are all the same repository and the same inode. An estate census
counted `convex-db`, `master-db`, and `imsg` as three repositories and, because each
carries the same ~51 linked worktrees under `.claude/worktrees/`, inflated a fleet-wide
worktree total by 102. The next census will make the same mistake unless it dedupes on
`repo_key`.

**One Convex deployment serves everything.** There is no separate development environment.
`convex/_generated/api.d.ts` is committed; `bun run setup` writes the other generated types.

**Credentials resolve at runtime, never from a tracked file.** Backend secrets are set with
`bunx convex env set`. No `.env` is tracked, so a local run of any component needs its
variables supplied first. Bun is the runtime throughout.

## Operating notes that span components

**The local checkout is routinely behind `origin/main`, and the Mac Mini deploys from
`origin/main`.** At the last audit the inspected checkout was 110 commits behind (three
weeks of work). Because `apps/imsg/scripts/deploy.sh` pulls `origin/main` on the Mini, the
imsg that runs there is whatever `origin/main` is, not whatever a local tree happens to be.
Re-check anything actionable against the remote tip before acting on a local checkout.
