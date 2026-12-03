# Twerkspace

A local Windows desktop app for running several coding agents at once. Agents live in rooms (a repo or a workspace folder); you chat with each one, approve its tool calls, and interrupt or steer it mid-task.

Agents run on **your own subscription login** (Claude Code for now). The app never uses API billing: it strips `ANTHROPIC_API_KEY` and friends from every agent's environment and refuses to start agents if Claude reports an API-key login.

Build spec: [BUILD_SPEC.md](BUILD_SPEC.md). Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Setup

You need:

- **Node.js 24** and npm.
- **Claude Code** installed and logged in with your Claude account: run `claude`, then `/login`. Check with `claude auth status`.
- **No C++ build tools.** `better-sqlite3` (13+) and `node-pty` (1.1+) ship N-API prebuilt binaries that load in Electron as they are. If a future upgrade drops those prebuilds, install the Visual Studio "Desktop development with C++" workload and Python, then remove `onlyModules: []` from `forge.config.mts`.

```
npm install
npm run check:native   # confirms the native modules load inside Electron
npm start
```

## Using it

1. Click **+ Room** and pick a git repo (or a workspace folder, optionally with repos attached).
2. Click **+ Add agent** under the room, name it, optionally pick a model.
3. Type a message and press **Ctrl+Enter**. Tool calls ask first: click **Allow** or **Deny**. Click **Interrupt** (or press **Esc** twice) to stop a turn, and send a new message at any time to steer.

App data (one SQLite file) lives in `%APPDATA%\Twerkspace`. Set `TWERK_USER_DATA` to use a different folder.

## Scripts

| Script                               | Does                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `npm start`                          | Runs the app with hot reload                                             |
| `npm test`                           | Unit tests, including the adapter contract suite against fakes           |
| `npm run test:live`                  | Contract suite against the real `claude` CLI. Uses a little of your plan |
| `npm run check:native`               | Loads better-sqlite3 and node-pty inside Electron                        |
| `npm run typecheck` / `npm run lint` | TypeScript and ESLint + Prettier                                         |

## Phase 1 (this version)

Rooms, one-at-a-time Claude agents, chat with streaming text, tool-call cards, permission buttons, interrupt and steering, login status. See [CHANGELOG.md](CHANGELOG.md).

## Known issues

- `npm run make` / `package` don't yet ship the native modules or the Agent SDK inside the app bundle (they're external to Vite). `npm start` is the supported way to run until packaging is set up.
- Assistant replies are shown as plain text (no Markdown rendering yet).
- No Electron end-to-end (Playwright) test yet.
- Several agents can run at once already, but concurrency caps, worktrees and the Terminal tab are phase 3.
