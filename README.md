# Comma

One app for iMessage, Slack and Gmail, built for one person. The app lives in `apps/imsg`. Its data lives in the Convex backend in `convex/`, with a contact graph behind it.

This started as a Todoist mirror called master-db. That part was retired in December 2026.

## Run it

```bash
git clone https://github.com/mimen/comma.git && cd comma
bun run setup
bun run typecheck && bun run lint && bun run test
```

To try the app on made-up data, follow [verify-imsg](.claude/skills/verify-imsg/DRIVERS.md).

## Where to look

| File | What it covers |
|---|---|
| [PROJECT.md](PROJECT.md) | The components and how they connect |
| [AGENTS.md](AGENTS.md) | Rules for changing code here |
| [apps/imsg/README.md](apps/imsg/README.md) | The app |
| [DEPLOY.md](DEPLOY.md) | How each part goes live |

## Not a goal

Other users. There is one account and one deployment.
