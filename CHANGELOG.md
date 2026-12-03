# Changelog

## 0.1.0 — Phase 1: Skeleton

- Electron Forge + Vite + React + TypeScript (strict) app, ESLint, Prettier, Vitest, CI on Windows and Linux.
- Rooms: add a repo room (folder with `.git`) or a workspace room (any folder, optionally with attached repos).
- One Claude Code agent per chat, on your Claude subscription: streaming replies, collapsible tool-call cards, inline Allow/Deny for permission requests, Interrupt (button, or Esc twice), and sending mid-turn to steer.
- Status bar shows the Claude login from `claude auth status`. Agents refuse to start on an API-key login.
- Adapter contract (`src/core/engines/types.ts`), FakeEngine, and a shared contract suite run against the fakes and, with `npm run test:live`, the real CLI.
- SQLite (WAL) storage for rooms, agents, transcripts and settings.
