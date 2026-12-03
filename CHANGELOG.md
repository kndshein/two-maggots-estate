# Changelog

## 0.4.0 — Majordomo and roaming agents

- Renamed from Twerkspace to **Two Maggots Estate**, everywhere: window title, package (`two-maggots-estate`), app ID, the renderer API (`window.estate`), IPC channels (`estate:*`), agent branches (`estate/<name>`), the majordomo's tools (`mcp__estate__*`), and `ESTATE_USER_DATA`. Data now lives in `%APPDATA%\Two Maggots Estate`; on first start the old `%APPDATA%\Twerkspace` database is copied over (the old folder is left alone). Existing agents keep their old `twerk/<name>` branches and worktrees.
- Agents stay in their room by default, so they keep their context: the majordomo is told to prefer an agent already in the room (`list_agents` shows each one's `lastTask`), then a new one there, and `delegate` refuses to move an agent unless it passes `move: true`. You can still move any agent yourself.
- Loop limit: at most 10 tasks per goal; after that the majordomo has to report back and wait for your next message.

- **Majordomo**: a lead agent that always exists, outside any room, open by default. Its tools (an in-process MCP server, `mcp__estate__*`): `list_rooms`, `list_agents`, `delegate` (to an existing agent, moving it if needed, or a new one in a room), `check`, `collect`, `cancel`. Only the majordomo gets them, and none of them can approve a permission prompt.
- When a delegated task's turn ends, the majordomo gets the agent's reply as a message, so it doesn't poll. Every hand-off is logged in a new `delegations` table and noted in its chat with a link to the agent.
- Guardrails: at most 5 tasks out at once, 5 agents per goal, and an agent that doesn't finish 3 tasks in a row needs the person. The majordomo doesn't count toward the concurrency cap.
- Agents can be moved to another room from the chat header. A repo room gives them a new worktree; the old branch is kept. Moving refuses while the agent is working, and asks first if its worktree has uncommitted changes.
- A session that can't be resumed (after a move) starts with a recap of the end of the agent's chat.
- Messages from the majordomo or a worker show who sent them.
- Database migration rebuilds `agents` so `room_id` can be empty; migrations that rebuild a table run with foreign keys off and are checked before they commit.
- Quitting now waits for every session's last events before closing the database.

## 0.3.0 — Phase 3: Many agents and steering

- Several Claude agents at once, with a cap of 3 running turns per engine (setting `engines.claude.concurrency`). Messages past the cap wait as **Queued** and start in order as turns finish; a queued message can be interrupted.
- Each agent in a repo room gets its own git worktree and branch (`estate/<name>`), made when the agent is created. Archiving removes the worktree and keeps the branch; it asks first if there are uncommitted changes.
- **Terminal** tab: the real `claude --resume <session>` in a pseudo-terminal, in the agent's folder, with API keys stripped. Opening it interrupts and closes the chat session so two processes never drive one session; closing it hands the session back to chat.
- Per-agent permission mode: ask before every tool (default), accept file edits, or plan only. Switching applies to a running session at once and is remembered.
- **Archive** button in the chat header.
- New dependency: `@xterm/addon-fit` (no telemetry).

## 0.1.0 — Phase 1: Skeleton

- Electron Forge + Vite + React + TypeScript (strict) app, ESLint, Prettier, Vitest, CI on Windows and Linux.
- Rooms: add a repo room (folder with `.git`) or a workspace room (any folder, optionally with attached repos).
- One Claude Code agent per chat, on your Claude subscription: streaming replies, collapsible tool-call cards, inline Allow/Deny for permission requests, Interrupt (button, or Esc twice), and sending mid-turn to steer.
- Status bar shows the Claude login from `claude auth status`. Agents refuse to start on an API-key login.
- Adapter contract (`src/core/engines/types.ts`), FakeEngine, and a shared contract suite run against the fakes and, with `npm run test:live`, the real CLI.
- SQLite (WAL) storage for rooms, agents, transcripts and settings.
