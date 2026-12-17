# Two Maggots Estate: build spec

> Hand this whole file to Claude Code at the root of an empty repo. Build **one phase at a time**. At the end of each phase, stop, run the phase's checks, and summarise what works and what doesn't before starting the next phase. Do not start a phase until the person says so.

Plan doc (the "why"): https://claude.ai/artifact/3khLU1gbRKzfyHi792B2Vo

---

## 0. What we're building

Two Maggots Estate is a local desktop app for Windows that runs several coding agents at once and makes them fun to watch and easy to steer.

- Agents sit in **rooms** of **one floor**: a cozy farm-sim style **community hall** (original art and layout, see phase 2). A room is a **repo** or a **workspace** (a folder, or a set of repos agents work across).
- You can **prompt any agent directly** (click it), or give a goal to the **lead agent**, which delegates to the others.
- **Notifications** tell you when an agent finishes, errors, or needs you.
- **No kanban board.** No multiple floors yet.
- **Claude Code only** for phases 1 to 5. Codex and Antigravity come in phase 6 through the same adapter contract, so design for them from day one but don't build them early.

## 1. Hard rules (apply in every phase)

1. **Subscription only, never API billing.** Every agent is the vendor's real CLI using the person's own login. When spawning any agent process, build its env from `process.env` and **delete** `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`. Add a unit test that asserts these are stripped.
2. **Local-first.** No server component. All state in one SQLite file under `app.getPath('userData')`. The app's own HTTP listeners bind to `127.0.0.1` only and require a random per-launch token.
3. **No telemetry.** No analytics or crash reporting. The only thing that may phone home is the updater (`src/main/updates.ts` and `updater.ts`), which reads this repo's GitHub releases directly and has Squirrel download the update from them. Do not add any other dependency that phones home, for any purpose. Reject PRs that add one.
4. **No Obsidian.** Never read or write an Obsidian vault.
5. **Never approve plans on the person's behalf.** The majordomo can't answer for the person: work starts only after the person replies to a plan, and an agent's request to leave plan mode waits for the person. Agents' tool permissions run in auto mode (Claude Code's, and `agy`'s for Antigravity), where a classifier decides and hands over what it can't. The majordomo may answer those prompts on the person's behalf, only on work it handed out to an agent in auto mode, and never a planner's (that could start work before the person chose) or one answering a question (it's only to read), the person's own ask rules', one Claude Code says needs the person, or an agent's not in auto mode; the person can always answer them in the UI. Linear and Harvest tools never go to the classifier in chat sessions: outside their allow list they ask the person. The majordomo's allow list has a few Linear writes, each named, that delete nothing (comments and attachments, besides issues): each one it or its subagents make gives the person a heads-up note in the majordomo's chat, and, when it names the issue by its key, also in the issue's thread if it has one, with a link to the issue when the app knows it. Claude Code tells the app of each through a hook, which sees subagents at any depth, in the foreground or the background. Agents' Linear writes are refused; they go through the majordomo. Only the majordomo has Harvest (it logs time); other agents' chat sessions don't load it.
6. **Don't touch global config silently.** Anything that writes outside the app's data folder or the agent's worktree (for example `~/.claude/settings.json`) asks first, backs up the file, and can be undone.
7. **Small, tested steps.** TypeScript `strict`. Every adapter method has a test. Every bug fix gets a regression test.
8. **No real data of any kind in the repo:** names, issue ids, hours, service ids, emails. Use made-up data. Real data for one-off fixes is read from a file outside the repo. The repo is public; `npm test` checks every tracked file for the shapes real data takes (`scripts/real-data.mjs`), and every line a change adds since its merge base with main for real issue ids, comments and Markdown included (the ids already in comments stay). CI runs that check on every change, docs-only ones too. The git hooks check what's staged the same way, and names against a deny-list kept outside the repo.

## 2. Stack

| Layer | Choice | Notes |
| --- | --- | --- |
| Shell | Electron (latest stable) | Scaffold with Electron Forge + Vite + TypeScript template |
| UI | React + TypeScript, Vite | Plain CSS modules or Tailwind; no heavy UI kit |
| State in UI | Zustand | One store per area (rooms, agents, chat, office) |
| Persistence | SQLite via `better-sqlite3` | Migrations in `src/core/db/migrations/*.sql` |
| Claude engine | `@anthropic-ai/claude-agent-sdk` | `query()` with streaming input |
| Terminal | `node-pty` + `@xterm/xterm` | ConPTY on Windows |
| Pixel office | Canvas 2D, ported from Pixel Agents (MIT) | See phase 2 |
| Tests | Vitest (unit), Playwright for Electron (e2e) | |
| Lint/format | ESLint + Prettier | |
| CI | GitHub Actions on `windows-latest` and `ubuntu-latest` | Includes native module rebuild |

Pin exact versions in `package.json` once installed. Upgrades are deliberate, never `^` drift for the SDK, `node-pty` or `better-sqlite3`.

**Native modules:** `better-sqlite3` and `node-pty` must be rebuilt for Electron. Configure Forge's rebuild (`@electron/rebuild`) and run it in CI from the first commit. On Windows this needs the "Desktop development with C++" Visual Studio build tools and Python; document this in the README.

## 3. Repo layout

```
two-maggots-estate/
  src/
    main/                 # Electron main process entry, window, tray, IPC wiring
    core/                 # Everything that owns agents. No React here.
      engines/
        types.ts          # The adapter contract (section 4). Engine-agnostic.
        claude/           # Claude Code adapter (Agent SDK)
        codex/            # phase 6
        antigravity/      # phase 6
      agents/             # AgentManager: lifecycle, registry, concurrency caps
      rooms/              # Room registry, workspace resolution
      git/                # Worktrees and branches
      terminal/           # node-pty sessions
      events/             # EventHub: typed pub/sub, persisted event log
      lead/               # Lead tools (MCP server) - phase 5
      notify/             # Notifications, badge, do-not-disturb - phase 4
      db/                 # better-sqlite3, migrations, repositories
      env.ts              # buildAgentEnv(): strips API keys (rule 1)
    preload/              # contextBridge API, typed
    renderer/             # React app
      office/             # Canvas renderer, sprites, pathfinding, layout editor
      chat/               # Chat view, tool-call cards, permission buttons
      terminal/           # xterm view
      rooms/              # Room sidebar / room settings
      lead/               # Lead chat - phase 5
      needs-you/          # Needs-you list - phase 4
    shared/               # Types shared by main and renderer (IPC payloads, events)
  test/
    unit/
    e2e/
    fakes/                # FakeEngine for tests (section 4.4)
  assets/
    manifest.json         # sprite sheet + animation map (committed)
    placeholder/          # tiny code-drawn fallback set (committed)
    vendor/               # downloaded asset packs (GITIGNORED: licenses forbid redistribution)
  CREDITS.md              # asset pack credits
  third_party/
    pixel-agents/LICENSE  # MIT notice for ported code
  docs/
    ARCHITECTURE.md
```

Process boundaries: the renderer never touches Node, the filesystem or child processes. It talks to `core` only through the typed preload API. `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.

## 4. The adapter contract (design now, used by every engine)

### 4.1 Types (`src/core/engines/types.ts`)

```ts
export type EngineId = 'claude' | 'codex' | 'antigravity';

export interface EngineInfo {
  id: EngineId;
  displayName: string;
  /** Checks the CLI is installed and logged in with a subscription account. */
  checkLogin(): Promise<{ ok: boolean; detail: string }>;
  capabilities: {
    structuredChat: boolean;     // false => terminal-only
    permissionRequests: boolean;
    interrupt: boolean;
    resume: boolean;
    mcpTools: boolean;           // can be the lead / receive app MCP tools
  };
  /** Command + args to open the real TUI in a PTY, resuming a session if given. */
  terminalCommand(opts: { cwd: string; sessionId?: string }): { file: string; args: string[] };
  start(opts: StartOptions): Promise<AgentSession>;
}

export interface StartOptions {
  agentId: string;
  cwd: string;                 // room folder or the agent's worktree
  model?: string;
  resumeSessionId?: string;
  systemPromptAppend?: string; // e.g. agent name/role
  mcpServers?: Record<string, unknown>; // app-provided tools (lead)
  onPermission: (req: PermissionRequest) => Promise<PermissionDecision>;
}

export interface AgentSession {
  readonly sessionId: Promise<string>;   // resolves once the engine reports it
  events: AsyncIterable<AgentEvent>;     // normalised stream, ends when the session ends
  send(text: string): Promise<void>;     // works mid-task (steering)
  interrupt(): Promise<void>;
  stop(): Promise<void>;                 // graceful, then kill after timeout
}

export type AgentEvent =
  | { kind: 'session'; sessionId: string }
  | { kind: 'assistant_text'; text: string; partial?: boolean }
  | { kind: 'tool_start'; toolUseId: string; tool: string; input: unknown }
  | { kind: 'tool_end'; toolUseId: string; ok: boolean; summary?: string }
  | { kind: 'permission_request'; requestId: string; tool: string; input: unknown }
  | { kind: 'status'; status: AgentStatus }
  | { kind: 'turn_end'; result: 'success' | 'error' | 'interrupted'; text?: string }
  | { kind: 'error'; message: string };

export type AgentStatus = 'starting' | 'thinking' | 'reading' | 'editing' | 'running_command'
  | 'waiting_permission' | 'idle' | 'error' | 'stopped';

export interface PermissionRequest { requestId: string; agentId: string; tool: string; input: unknown }
export type PermissionDecision =
  | { behavior: 'allow'; updatedInput?: unknown }
  | { behavior: 'deny'; message: string };
```

Status is derived in the adapter from tool names: `Read/Glob/Grep/WebFetch/WebSearch` → `reading`; `Edit/Write/MultiEdit/NotebookEdit` → `editing`; `Bash` → `running_command`; text streaming → `thinking`; turn end → `idle`. The office animates from `AgentStatus` only, so it never needs to know the engine.

### 4.2 Rules for every adapter

- Only the adapter knows the vendor's wire format. Everything above it sees `AgentEvent`.
- Use `buildAgentEnv()` from `src/core/env.ts` for every spawned process.
- Never read, copy or pass auth tokens. Only launch CLIs the person already logged into.
- If an engine can't do structured chat reliably, set `capabilities.structuredChat = false`; the UI then shows only the Terminal tab and a coarse status from process activity.

### 4.3 Shared adapter test suite

`test/unit/engines/contract.test.ts` is a parameterised suite run against every engine (with a recorded or fake transport in CI, and a real-CLI smoke mode behind `ESTATE_LIVE=1`): start → session id arrives → send prompt → events stream → permission request round-trip (allow and deny) → interrupt mid-turn → send again → stop → resume by session id. An engine ships only when this passes.

### 4.4 FakeEngine

`test/fakes/fake-engine.ts` implements `EngineInfo` with a scripted event stream. Use it for UI, office and lead tests so they never need a real CLI.

## 5. Claude adapter details (`src/core/engines/claude/`)

Verify each API name against the current docs before coding: https://code.claude.com/docs/en/agent-sdk/typescript

- `import { query } from '@anthropic-ai/claude-agent-sdk'`.
- **Streaming input mode:** pass `prompt` as an `AsyncIterable<SDKUserMessage>` backed by a queue. `send(text)` pushes `{ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }`. Streaming input is required for `interrupt()`, `setPermissionMode()` and `setModel()`.
- **Options:**
  - `cwd`: the room folder or agent worktree.
  - `model`: optional.
  - `resume`: previous session id when resuming.
  - `env`: `buildAgentEnv()` (the SDK replaces the env, so start from a copy of `process.env` to keep `PATH`).
  - `canUseTool: (toolName, input, { signal, title, decisionReason }) => ...` → emit `permission_request` (with the title and the auto-mode classifier's reason), await the decision via `onPermission`, return `{ behavior: 'allow', updatedInput: input }` or `{ behavior: 'deny', message }`. Respect `signal` (abort → deny).
  - `permissionMode: 'auto'` (UI can switch to `'default'`, `'acceptEdits'` or `'plan'` per agent via `setPermissionMode`, which fails if Claude refuses the mode). Never `bypassPermissions`: a session that reports it is stopped. The `init` and `status` messages say which mode Claude really runs in; another than the one set shows a note in the chat. Calls the classifier blocks (`permission_denied`) show on their tool card with its reason.
  - `settingSources: ['user', 'project', 'local']` so the person's normal Claude Code settings and CLAUDE.md files apply.
  - `systemPrompt: { type: 'preset', preset: 'claude_code', append: <agent name/role> }`.
  - `includePartialMessages: true` for live typing in chat.
  - `abortController`: one per session, used by `stop()`.
  - `pathToClaudeCodeExecutable`: if the person has `claude` installed, resolve it (`where claude` on Windows) and use it so the app and the TUI run the same version. Otherwise the SDK's bundled binary is fine.
  - `mcpServers`: app tools for the lead (phase 5).
- **Messages → events:** `system`/`init` → `session` (capture `session_id`); `stream_event` → partial `assistant_text`; `assistant` content blocks → `assistant_text` / `tool_start`; `user` tool results → `tool_end`; `result` → `turn_end` (store `session_id` again).
- **Login check:** run `claude auth status` (with the stripped env) and parse it. Show the result in the status bar. If it reports an API key rather than a claude.ai login, show a red warning and refuse to start agents.
- **Terminal command:** `claude --resume <sessionId>` in the agent's cwd. Before opening the terminal, `interrupt()` and close the SDK query so two processes never drive one session at once. When the terminal closes, the Chat tab can resume the SDK session.
- **Usage/limits:** if the SDK exposes plan-usage or rate-limit info, surface it; if not, skip it. Don't fake numbers.

## 6. Data model (SQLite)

```sql
CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('repo','workspace')),
  path TEXT NOT NULL,            -- repo root, or workspace folder
  layout_x INTEGER, layout_y INTEGER, layout_w INTEGER, layout_h INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE room_repos (         -- repos inside a workspace room
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  repo_path TEXT NOT NULL,
  PRIMARY KEY (room_id, repo_path)
);
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  name TEXT NOT NULL,
  engine TEXT NOT NULL,           -- 'claude' | 'codex' | 'antigravity'
  model TEXT,
  role TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('worker','lead')),
  session_id TEXT,                -- engine session id for resume
  worktree_path TEXT,
  branch TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  sprite TEXT,                    -- character look
  desk_x INTEGER, desk_y INTEGER,
  created_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE TABLE messages (           -- chat transcript as shown in the UI
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  role TEXT NOT NULL,             -- 'user' | 'assistant' | 'tool' | 'system'
  body_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE events (             -- normalised AgentEvent log, for replay and debugging
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE needs_you (          -- phase 4
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kind TEXT NOT NULL,             -- 'permission' | 'question' | 'error' | 'done'
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE TABLE delegations (        -- phase 5
  id TEXT PRIMARY KEY,
  lead_agent_id TEXT NOT NULL,
  worker_agent_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  task TEXT NOT NULL,
  status TEXT NOT NULL,           -- 'running' | 'done' | 'failed' | 'cancelled'
  result_text TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
```

Use WAL mode. All writes go through `src/core/db` repositories; nothing else runs SQL.

## 7. IPC

One typed API exposed by preload as `window.estate`. Requests are `invoke`/`handle`; streams are a single `estate:event` channel carrying `{ agentId, event: AgentEvent }` plus app-level events (room changed, login changed, needs-you changed). Define every payload in `src/shared/ipc.ts` and validate inputs in main with zod.

Minimum surface: `rooms.list/create/update/remove`, `agents.list/create/send/interrupt/stop/resume/archive/setPermissionMode`, `permissions.respond(requestId, decision)`, `terminal.open/write/resize/close` (data streamed on `estate:pty:<id>`), `engines.loginStatus`, `settings.list/set` (only the settings in `src/shared/settings.ts`, each checked against its own type).

## 8. Phases

Each phase ends with a **gate**: something the person can use for a day. Stop at each gate.

### Phase 1: Skeleton (one Claude agent)

Build:
- Electron Forge + Vite + React + TS scaffold, strict TS, ESLint/Prettier, Vitest, CI on Windows and Linux with native rebuild.
- `buildAgentEnv()` + its test.
- SQLite with migrations; `rooms` and `agents` and `messages` tables.
- Room registry: add a repo room (pick folder; must contain `.git`) or a workspace room (pick folder, optionally attach repos).
- The full adapter contract types, `FakeEngine`, and the Claude adapter.
- Plain chat view for one agent: streaming assistant text, collapsible tool-call cards, inline Allow/Deny buttons for permission requests, an Interrupt button, a text box that works mid-turn.
- Status bar: Claude login state from `claude auth status`.
- Simple list of rooms and agents (no office yet).

Gate: the person creates a room, starts one Claude agent in it, chats, approves a tool call, interrupts and redirects it, all on their Claude subscription.

Checks: contract suite passes for Claude (fake + live smoke), env-strip test passes, app starts on Windows from `npm start`.

### Phase 2: Pixel office

Port from Pixel Agents (https://github.com/pablodelucca/pixel-agents, MIT). Copy only what's needed into `src/renderer/office/` and keep its MIT notice in `third_party/pixel-agents/LICENSE` plus a header comment in each ported file.

Take: Canvas 2D renderer, tile map, character state machine, pathfinding, layout editor and its JSON layout format. Leave: VS Code extension shell, its terminal spawning.

**Aesthetic: a cozy farm-sim community hall.** The person wants the look and feel of a Stardew Valley-style cozy farming game, set in a village community hall. This is a personal, non-commercial project and must not infringe copyright, so:

- **Use only licensed asset packs or original art.** Never use sprites, tiles, portraits, fonts, music or sounds extracted from Stardew Valley, and don't recreate its specific characters (for example Junimos), its Community Center floor plan, or its UI. "Inspired by the genre" is the bar: warm 16-bit palette, wooden floors, soft shadows, plants, day/night lighting.
- **Recommended packs** (the person downloads them; check each license page before use):
  - [Sprout Lands](https://cupnooble.itch.io/sprout-lands-asset-pack) by Cup Nooble: pastel 16x16 farm tiles and farmer animations. Free tier is non-commercial only; Premium (about $4) adds idle, walk, run and tool animations in 4 directions. Credit Cup Nooble. **No redistribution, even modified.**
  - [Mana Seed Farmer Sprite System](https://seliel-the-shaper.itch.io/farmer-base) by Seliel the Shaper: richer layered farmer characters (64x64 cells, 150+ animations, hair/hat/outfit variants) for giving each agent a distinct look. Read the Mana Seed user license before use.
  - Interior furniture and wall tiles for the hall: pick a compatible cozy interior pack (16x16) during this phase; if none fits, draw simple furniture in code.
- **Assets never go in git.** Licenses forbid redistribution, so put downloaded packs in `assets/vendor/` (gitignored). The repo ships only an `assets/manifest.json` that maps sprite sheets, frame rectangles and animations to names, plus a tiny placeholder set drawn in code so the app runs without the packs. Add a startup check that tells the person which packs are missing and where to put them. Add a `CREDITS.md` listing each pack and author.
- Don't ship Pixel Agents' bundled character art (its license is unconfirmed) or Munder Difflin's LimeZu tileset.

Build:
- One floor: **the community hall**, an original layout. Each room is a wing or corner of the hall (for example a workshop, a library nook, a greenhouse, a kitchen) with a hand-painted-style wooden sign showing the room name. Room positions stored on `rooms.layout_*`; the layout editor can move/resize rooms and place desks, workbenches and decor.
- One farmer-villager character per agent at its workbench in its room, with a look chosen at creation (hair, outfit, hat). Animations by `AgentStatus`: hammering or writing at the bench (`editing`, `thinking`), reading a book (`reading`), working a little machine (`running_command`), raised hand + speech bubble with a "!" (`waiting_permission`), dizzy stars (`error`), idle wander, watering plants or petting a cat (`idle`), a small hop and sparkle on `turn_end` success.
- Ambient touches, all optional and off by default if they cost performance: day/night tint that follows the clock, a hall cat that wanders, falling leaves outside the windows.
- Click a character → opens its chat panel. Hover → name, room, status, last line of output.
- Office stays smooth at 60fps with 10 characters; pause rendering when the window is hidden.

Gate: with two Claude agents in two rooms of the hall, the person can tell at a glance who's working and who needs them, and it feels cozy.

### Phase 3: Many Claude agents and steering

Build:
- Multiple concurrent agents; per-engine concurrency cap (default 5 for each engine, set per engine), extra starts queue.
- Git worktree per agent in repo rooms: `git worktree add <userData>/worktrees/<roomId>/<agentName> -b estate/<agentName>`; clean up on archive (ask first if the worktree has uncommitted changes). Workspace rooms run in the workspace folder (no worktree) unless the person picks a repo.
- Agent panel with **Chat** and **Terminal** tabs. Terminal uses `node-pty` + xterm, runs `claude --resume <sessionId>`; follow the hand-off rule in section 5.
- Per-agent permission mode switch (auto, the default / ask every time / accept edits / plan). The terminal starts in the agent's mode.
- Persistence: on app start, restore rooms, agents, transcripts; agents come back `idle` and resume their session on the next message.
- Graceful shutdown: interrupt and close all sessions on quit.

Gate: three Claude agents in two rooms survive an app restart, and the person can hop into any of them in the terminal and back.

### Phase 4: Notifications

Build:
- Call `app.setAppUserModelId('com.twomaggotsestate.app')` early (required for Windows toasts).
- Native notifications for: permission request, turn finished, error, lead question (phase 5). Click → focus app and open that agent.
- Taskbar overlay badge / tray icon count of open Needs-you items.
- Needs-you list panel backed by `needs_you`; approving a permission from it works the same as in chat.
- Do-not-disturb hours in settings (notifications queue silently; badge still updates).
- Optional, asked first: install Claude Code hooks into `~/.claude/settings.json` (back up first, mark entries so they can be removed) so Claude sessions started **outside** the app (plain terminal) also appear in the office. Hooks are a small Node script that POSTs the stdin JSON to `http://127.0.0.1:<port>/hook?token=...`. Use `Notification`, `Stop`, `PermissionRequest`, `SessionStart`, `SessionEnd`. On Windows, invoke with `node <script>` rather than a shell script. Agents the app itself starts don't need this; they report through the SDK.

Gate: the person leaves the app in the background and only comes back when pinged.

### Phase 5: Lead agent

The lead is an ordinary agent with `role = 'lead'` (Claude by default) plus an app-provided MCP server. For Claude, build it in-process with the SDK's `createSdkMcpServer({ name: 'estate', tools: [...] })` and `tool(name, description, zodShape, handler)`, passed via `mcpServers`, and allowed via `allowedTools: ['mcp__estate__*']`.

Tools:

| Tool | Input | Does |
| --- | --- | --- |
| `list_agents` | `{}` | Agents with id, name, room, engine, status, current task |
| `list_rooms` | `{}` | Rooms with kind, path, repos |
| `delegate` | `{ room, task, agent?, engine?, name? }` | Messages an existing agent, or creates one in that room. Returns a delegation id. |
| `check` | `{ delegationId }` | Status plus the worker's latest summary |
| `collect` | `{ delegationId }` | Final answer, files changed, branch name |
| `cancel` | `{ delegationId }` | Interrupts the worker |
| `ask_papa` | `{ question, options? }` | Adds a Needs-you item and notification; returns when answered |
| `answer_permission` | `{ requestId, allow, reason? }` | Answers a worker's open tool prompt for the person (refuses a plan's approval); notes it in the worker's chat |

Guardrails:
- Workers don't get these tools: delegation is one level deep.
- Workers' tool prompts go to the person; the lead hears about those on its work delegations and may answer them for the person with `answer_permission`, never a plan's approval (an agent asking to leave plan mode), a planner's prompt or a question's, its own, the person's own ask rules, one Claude Code says needs the person, Linear and Harvest actions, or an agent not in auto mode.
- Caps: per-engine concurrency cap applies; as many delegations running per engine as its concurrency cap (default 5); max 5 workers per goal; loop breaker pauses the lead and asks the person if the same worker is re-delegated 3 times without a `done` result.
- Every delegation is logged in `delegations` and shown in the Lead chat as a thread linking to the worker's chat.

UI: a **Lead chat** panel. In the office, the lead walks to the worker's desk and drops a note when delegating, then walks back.

Gate: the person gives the lead one goal; it splits the work across two Claude agents in different rooms and reports back with a summary.

### Phase 6: Codex and Antigravity

Only after phases 1 to 5 are solid.

- Codex (ChatGPT login): spike first, then pick the structured path: Codex app-server or an ACP adapter. Terminal fallback runs the real `codex` TUI.
- Antigravity (Google login): the person uses Antigravity CLI and is fine with it being wrapped. Spike its headless/ACP options, then implement. Terminal fallback runs its real TUI.
- Strip `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY` (already in `buildAgentEnv`). Never read their token files.
- Login check per engine in the status bar.
- Turn off each CLI's own usage statistics for app-started agents if it has a setting for that.
- Character look per engine. Lead can delegate to any engine (`delegate` accepts `engine`); an engine with `mcpTools: true` can be the lead.
- Confirm each CLI runs natively on Windows; if one doesn't, run it under WSL and document it.

Gate: the shared contract suite passes for all three engines, and the lead can mix engines in one goal.

## 9. UX notes

- Layout: office floor fills the main area; right-side panel for the selected agent (Chat / Terminal tabs); left rail with rooms, Lead chat button (phase 5), Needs-you count (phase 4); status bar at the bottom with login state per engine.
- Keyboard: `Ctrl+K` command palette (new agent, new room, jump to agent), `Ctrl+Enter` send, `Esc` interrupt the selected agent (with confirm).
- Tool-call cards: one line collapsed (tool, short target, duration), expandable to input/output; diffs rendered with syntax highlighting.
- Empty states should teach: "Add a room to get started", "Click a character to chat".

## 10. Definition of done for any phase

- Gate scenario works on the person's Windows PC from a fresh `npm install && npm start`.
- CI green on `windows-latest` and `ubuntu-latest`.
- No new dependency that sends telemetry; `npm ls` reviewed.
- README updated: setup (including Windows build tools), how to run, what this phase added, known issues.
- Short `CHANGELOG.md` entry.

## 11. Open items to confirm while building

- Which interior furniture pack fits the community hall (phase 2).
- Whether the Agent SDK exposes plan-usage / rate-limit info (phase 3 nice-to-have).
- Codex and Antigravity structured-output options (phase 6 spike).
