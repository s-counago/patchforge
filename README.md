# Forgeware

Add the feature your favourite open-source app is missing, and keep it working after every update.

**[forgeware.sejio.computer](https://forgeware.sejio.computer)**

A Forgeware mod is a small, readable change to an open-source app. When the app publishes a new version, Forgeware applies the change again, tests it, builds it in public on GitHub Actions and publishes the download.

## Mods

| Mod | App | What it adds |
|---|---|---|
| [Daily Markdown log](mods/anomalyco-hex/daily-markdown-log) | [Hex](https://github.com/anomalyco/hex) | Saves everything you dictate to one Markdown file per day, on your computer |

Forgeware is independent and not affiliated with the apps it modifies.

## Make a mod

Forgeware Studio runs on your computer and uses the Claude Code, Codex or Antigravity you already have. Your sign-in stays in that app. You see the change before anything is sent. Details: [docs/LOCAL_AGENTS.md](docs/LOCAL_AGENTS.md).

Studio needs Git. To run it from source, with Node.js 24:

```bash
npm install
npm run studio
```

## How it works

1. `mods/<app>/<mod>/` holds the change (`patch.diff`), what it should do (`spec.md`) and how to build it (`mod.yaml`).
2. On each new version, Forgeware tries to apply the change as it is. If the code around it moved, Git merges it. Only if both fail does an AI rewrite it, and a person reviews that before anyone can download it.
3. An automatic check blocks new network access, processes, dependencies and binary files unless the mod declares them.
4. GitHub Actions runs the mod's tests and builds the app.

| Path | Contents |
|---|---|
| `src/` | Engine and command-line tool |
| `src/studio/`, `studio/` | Studio server and interface |
| `src/cloudflare/`, `web/` | Public website |
| `mods/` | Published mods |

## Development

```bash
npm test                 # Engine, website API and Studio
npm run test:e2e         # Website and Studio in a real browser
npm run studio:exe       # Build the Windows app in dist-exe/
npm run cf:deploy        # Deploy the website
npm run submissions:import -- <id>   # Bring a submitted mod into the repo for review
```

More, in Spanish: [roadmap](docs/ROADMAP.md), [open decisions](docs/OPEN_DECISIONS.md), [architecture](docs/ARCHITECTURE_AND_IDEAS.md).

## License

MIT. Each mod also follows the licence of the app it changes.
