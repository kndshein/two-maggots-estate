# Architecture

How Two Maggots Estate works inside, from a macro view: its parts, and how they talk to each other. Each diagram has a table of where its parts live in the code (`path:line`, as of the commit this doc was last checked against). Where the code didn't settle something, the doc says so; see [Open questions](#open-questions).

Words used throughout:

- **Papa**: the person using the app.
- **Majordomo**: the one Claude session that coordinates everything (the `lead` agent). It alone gets the app's tools.
- **Agent**: a Claude Code or Antigravity session that does the work, in a **room** (a repo, or a workspace of repos), on its own git **worktree**.
- **Thread**: everything said about one issue (or one topic). **Asks** in a thread are what waits on someone; the ones waiting on Papa make up **Needs-you**.

Contents:

1. [Overview](#1-overview)
2. [Electron: main, preload, renderer and IPC](#2-electron-main-preload-renderer-and-ipc)
3. [Startup, and what the main process builds](#3-startup-and-what-the-main-process-builds)
4. [The majordomo and its app tools](#4-the-majordomo-and-its-app-tools)
5. [Agents and their engines](#5-agents-and-their-engines)
6. [Delegation, planning, the queue and room limits](#6-delegation-planning-the-queue-and-room-limits)
7. [Flow: Papa writes → majordomo → tell_papa → thread](#7-flow-papa-writes--majordomo--tell_papa--thread)
8. [Flow: delegate → agent runs → report back](#8-flow-delegate--agent-runs--report-back)
9. [Threads, asks and Needs-you](#9-threads-asks-and-needs-you)
10. [Rooms, worktrees and branches](#10-rooms-worktrees-and-branches)
11. [Dev servers and background processes](#11-dev-servers-and-background-processes)
12. [Timekeeping and what goes to Harvest](#12-timekeeping-and-what-goes-to-harvest)
13. [The database and its migrations](#13-the-database-and-its-migrations)
14. [Linear, Harvest and GitHub](#14-linear-harvest-and-github)
15. [Updates and releases](#15-updates-and-releases)
16. [Open questions](#open-questions)

---

## 1. Overview

```mermaid
flowchart TB
  Papa(["Papa"])

  subgraph Electron["Electron app"]
    direction LR
    R["Renderer<br/>React + zustand stores<br/>(sandboxed)"]
    P["Preload<br/>window.estate"]
    subgraph Main["Main process"]
      IPC["IPC router<br/>zod-checked, hold rules"]
      Core["Core services<br/>(createApp)"]
      Hub["EventHub"]
    end
  end

  DB[("SQLite<br/>estate.sqlite")]
  Lead["Majordomo session<br/>Claude Agent SDK"]
  Workers["Agent sessions<br/>Claude Code / Antigravity"]
  WT["Git worktrees<br/>per agent"]
  Dev["Dev servers<br/>and terminals"]

  Linear["Linear"]
  Harvest["Harvest"]
  GitHub["GitHub"]

  Papa --> R
  R -- invoke --> P -- "estate:invoke" --> IPC --> Core
  Core --> Hub -- "estate:event" --> P --> R
  Core <--> DB
  Core <--> Lead
  Core <--> Workers
  Workers --> WT
  Core --> Dev
  Core -- "read-only MCP" --> Linear
  Lead -- "claude.ai connectors" --> Linear
  Lead -- "claude.ai connector" --> Harvest
  Core -- "gh CLI: PRs" --> GitHub
  Main -- "updates" --> GitHub
```

The window never touches Node or the disk. Everything goes through one invoke channel into the main process, where `createApp` has wired the core services together. Core keeps all state in one SQLite file and runs the agents. The majordomo reaches Linear's writes and Harvest only through Papa's claude.ai connectors, in its own Claude session; the app itself reads Linear and never calls Harvest.

| Part                      | Where                                                    |
| ------------------------- | -------------------------------------------------------- |
| Window creation           | `src/main/index.ts:54-92`                                |
| Preload (`window.estate`) | `src/preload/index.ts:7-28`                              |
| IPC router                | `src/main/ipc.ts:303-327`                                |
| Core wiring               | `src/main/app.ts:82-477`                                 |
| EventHub                  | `src/core/events/event-hub.ts:6-23`                      |
| Database                  | `src/core/db/index.ts` (opened at `src/main/app.ts:109`) |

---

## 2. Electron: main, preload, renderer and IPC

```mermaid
flowchart TB
  subgraph Renderer["Renderer (sandbox, no Node)"]
    Views["Views<br/>App.tsx panels: Needs-you, thread,<br/>room, time, settings, agent chat"]
    Stores["zustand stores<br/>agents, chat, threads, rooms,<br/>view, settings, drafts..."]
    Bridge["bridge.ts<br/>connect() + handleEvent()"]
    Xterm["TerminalView (xterm.js)"]
  end

  subgraph Preload["Preload"]
    API["window.estate<br/>invoke / onEvent / onTerminalData"]
  end

  subgraph Main["Main process"]
    Router["ipcMain.handle('estate:invoke')"]
    Zod["schemas[channel].safeParse"]
    Hold["throughHold<br/>look / block / fake answer"]
    Handlers["handlers table<br/>~90 channels"]
    Hub["EventHub"]
    Fwd["forward every event<br/>to every window"]
    Pty["node-pty"]
  end

  Views --> Stores
  Views -- "invoke(channel, input)" --> API
  API -- "estate:invoke" --> Router --> Zod --> Hold --> Handlers
  Handlers -- "{ok, value} or {ok:false, error}" --> API
  Handlers --> Hub
  Hub --> Fwd -- "estate:event" --> API --> Bridge --> Stores
  Pty -- "estate:pty:&lt;id&gt;" --> API --> Xterm
```

- **One request channel.** Every request is `invoke(channel, input)` on `estate:invoke`. Main rejects unknown channels, checks the input against that channel's zod schema, passes it through the hold's rule for the channel, and answers with an `{ok, value}` / `{ok: false, error}` envelope, never a stack trace. The handler table is typed over every channel, so a channel without a handler doesn't compile.
- **One event channel.** Core publishes `AppEvent`s on the EventHub; main sends each one to every window on `estate:event`. The renderer's `bridge.ts` maps each event onto store setters. At start it also loads snapshots through `invoke`. For updates, time, Linear, threads, room messages and settings, an event that arrived first wins over the snapshot; the other snapshots overwrite.
- **Terminal output** skips the hub: node-pty output goes straight to `estate:pty:<terminal id>`, and the preload only lets the page listen on UUID ids.
- **Lockdown.** The window has `contextIsolation`, `sandbox` and no `nodeIntegration`; links open in the system browser and in-page navigation is blocked. ESLint forbids the renderer from importing Node, Electron, `core/` or `main/`.
- **One window**, no tray or app menu: the page draws its own title bar buttons (`window.*` channels).

| Part                                          | Where                                                     |
| --------------------------------------------- | --------------------------------------------------------- |
| Channel names                                 | `src/shared/channels.ts:3-6`                              |
| Channel schemas, `AppEvent` union, envelope   | `src/shared/ipc.ts:47-289`, `:408-450`, `:476`            |
| Router: unknown channel, zod, hold, envelope  | `src/main/ipc.ts:305-325`                                 |
| Handler table typed over every channel        | `src/main/ipc.ts:21`, `:300`                              |
| Hold rules per channel                        | `src/main/hold.ts:16-117`, `throughHold` `:125-131`       |
| Hub → windows                                 | `src/main/index.ts:137-144`                               |
| Terminal output channel                       | `src/main/index.ts:130-132`, `src/preload/index.ts:18-25` |
| Window options and link handling              | `src/main/index.ts:55-81`                                 |
| Renderer import ban                           | `eslint.config.mjs:18-34`                                 |
| Bridge: event switch; subscribe and snapshots | `src/renderer/store/bridge.ts:13-98`, `:106-190`          |
| Panels                                        | `src/renderer/App.tsx:136-158`                            |
| Window buttons                                | `src/main/ipc.ts:292-298`                                 |

The renderer also reports back what Papa is doing: `ui.viewing` (which agent, panel or thread is open and whether the window is focused) and `ui.activity` (at most every 30 s), which feed notifications and timekeeping (`src/renderer/App.tsx:41-91`, `src/main/ipc.ts:185-199`).

---

## 3. Startup, and what the main process builds

```mermaid
flowchart TB
  Start(["app starts"]) --> Folder["chooseFolder<br/>installed: usual folder or ESTATE_USER_DATA<br/>dev build: its own Dev / Sample folder<br/>(or ESTATE_USER_DATA)"]
  Folder -- refused --> Box["error box, exit"]
  Folder --> Lock{"Squirrel event or<br/>second copy?"}
  Lock -- yes --> Quit["quit (a second copy<br/>hands over to the first)"]
  Lock -- no --> Create["createApp(dataDir)"]
  Create --> OpenDB["open estate.sqlite<br/>run migrations"]
  OpenDB --> Check{"checkFolder:<br/>is this folder the app's own?"}
  Check -- "copy / sample" --> OnHold["on hold<br/>query_only, no engines,<br/>no goLive"]
  Check -- own --> Build["build services"]
  OnHold --> Build
  Build --> Live{"on hold?"}
  Live -- no --> GoLive["goLive()<br/>recover agents, start Needs-you and time,<br/>clean up dev servers, ensure majordomo"]
  Live -- yes --> Ipc
  GoLive --> Ipc["registerIpc, forward hub events"]
  Ipc -- "not on hold" --> CarryOn["carryOn()<br/>check logins, resend lost news,<br/>start the majordomo's work, resend unsent time"]
  CarryOn --> Win["createWindow, startUpdates"]
```

`createApp` builds the service graph below. A solid arrow means "is given and calls"; a dotted one is wired after both exist, to break a cycle. Almost every service is also given the repos (the database) and the EventHub; those arrows are left out.

```mermaid
flowchart TB
  Lead["LeadService<br/>(majordomo)"]
  Threads["ThreadService"]
  NeedsYou["NeedsYouService"]
  Time["TimeKeeper"]
  Agents["AgentManager"]
  Dev["DevServerService"]
  Janitor["Janitor"]
  Term["TerminalService"]
  Rooms["RoomRegistry"]
  Engines["Engines<br/>Claude, Antigravity"]
  Logins["Logins<br/>(engine sign-ins, limits)"]
  LinearS["LinearService"]

  Lead --> Agents & Time & Threads & Dev & Rooms
  Lead --> LinearS
  NeedsYou --> Threads & Agents
  Time --> Agents
  Time --> LinearS
  Dev --> Agents & Rooms
  Term --> Agents & Engines
  Agents --> Rooms & Engines & Logins
  Threads -. "peers (lazy)" .-> Lead
  Agents -. "setThreads" .-> Threads
  Agents -. "lead tools, briefing,<br/>stop check" .-> Lead
  Agents -. "worker hooks" .-> Dev & Janitor
```

- **The hold.** A data folder carries a mark naming its own folder. Opened from anywhere else (a copy), or marked as sample data, the app comes up on hold: the database is `query_only`, there are no engines, `goLive()` never runs, and `hold.ts` says per channel whether the window may use it. `goLive()` is the only place startup runs, changes or stops anything, with three exceptions before it: migrations (an older database can't be read without them), the folder mark `checkFolder` writes, and the opened-at setting (`src/main/app.ts:114`).
- **Dev builds** get their own data folder and are refused the installed app's.
- **Quitting** waits up to 8 s for `close()`: stop the majordomo's hand-outs, mark running tasks cancelled, count agents' time up to now, close terminals, stop every dev server, then shut the sessions down.

| Part                                                                | Where                                                                                        |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Folder choice, refusal, single-instance lock                        | `src/main/index.ts:20-45`, `src/main/data-folder.ts:130-146`                                 |
| Sample data, legacy folder carry-over                               | `src/main/index.ts:94-103`, `src/main/sample-data.ts:33-52`, `src/main/legacy-data.ts:13-23` |
| Open db, hold check, `query_only`                                   | `src/main/app.ts:109-114`, `src/main/data-folder.ts:81-93`                                   |
| Services built                                                      | `src/main/app.ts:116-270`, `:404-448`                                                        |
| Hooks between agents, dev servers and the majordomo                 | `src/main/app.ts:286-303`                                                                    |
| `roomsChanged` (load, moot asks, paused tasks, free slots, helpers) | `src/main/app.ts:275-285`                                                                    |
| `goLive` / `carryOn` / `stop`                                       | `src/main/app.ts:306-400`                                                                    |
| Startup order after `createApp`                                     | `src/main/index.ts:115-155`                                                                  |
| Quit with 8 s cap                                                   | `src/main/index.ts:164-176`, `src/main/app.ts:469-476`                                       |

---

## 4. The majordomo and its app tools

```mermaid
flowchart LR
  subgraph MainProc["Main process"]
    AM["AgentManager<br/>role = lead, engine = claude<br/>cwd = &lt;data&gt;/majordomo"]
    LS["LeadService<br/>tools(), briefing(), stopCheck()"]
    MCP["In-process MCP server 'estate'<br/>createSdkMcpServer"]
  end
  SDK["Claude Agent SDK query()<br/>claude_code preset + app prompt"]
  CAI["Papa's claude.ai connectors<br/>Linear (writes ask first)<br/>Harvest (log_time, update_time_entry allowed)"]

  AM -- "start / resume session" --> SDK
  LS -- "tool list" --> MCP
  MCP -- "mcpServers" --> SDK
  SDK -- "mcp__estate__*" --> MCP
  SDK --> CAI
  SDK -- "Stop hook" --> LS
```

The majordomo is the agent row with role `lead`. It always runs on Claude: `ensureLead` creates it once, in the folder `<data folder>/majordomo`. Its session is a Claude Agent SDK `query()` with the `claude_code` system prompt preset plus the app's prompt. It resumes by the stored session id; a fresh session gets `lead.briefing()` instead. The app keeps its own copy of the transcript in `messages`.

Its app tools are served from an in-process MCP server named `estate`, so the model calls them as `mcp__estate__<name>`. Only the majordomo gets them; agents get a single `dev_server` tool from the same mechanism ([§11](#11-dev-servers-and-background-processes)). A `Stop` hook runs `stopCheck`: a reply that asked Papa something outside an ask is sent back to put it in one.

| Group            | Tools (defined at `src/core/lead/lead-service.ts:<line>`)                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rooms and queue  | `list_rooms` 637, `list_queue` 644, `start_queued` 651, `move_queued` 665, `release_issue` 678, `drop_queued` 697                                                                                                                     |
| Agents and tasks | `list_agents` 703, `plan` 710, `delegate` 733, `check` 769, `collect` 779, `read_chat` 789, `cancel` 809, `pause_task` 820, `resume_task` 830, `add_to_task` 841, `release_tasks` 876, `stop_background` 886, `answer_permission` 949 |
| Time             | `issue_done` 902, `harvest_logged` 909                                                                                                                                                                                                |
| Threads          | `tell_papa` 1101, `place_message` 1293, `list_threads` 1500, `bill_client` 1534, `read_thread` 1549, `answer_agent` 1598                                                                                                              |
| Dev servers      | `list_dev_servers` 2014, `start_dev_server` 2021, `stop_dev_server` 2036                                                                                                                                                              |

| Part                                                      | Where                                                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `ensureLead`                                              | `src/core/agents/agent-manager.ts:557-568`                                                                                         |
| Session options: cwd, prompt, tools, shell guard, Harvest | `src/core/agents/agent-manager.ts:2094-2203` (Harvest only for the lead: `:2175`)                                                  |
| Resume, fresh-session briefing                            | `src/core/agents/agent-manager.ts:2146-2160`, `src/core/lead/lead-service.ts:2589`                                                 |
| `query()` call and options                                | `src/core/engines/claude/engine.ts:397-400`, `:679-741`                                                                            |
| MCP server `estate`                                       | `src/core/engines/claude/engine.ts:323`, `:353-390`, `:734-738`                                                                    |
| Tool list                                                 | `src/core/lead/lead-service.ts:634-982` (thread tools from `:1098`, dev server tools from `:2009`), wired at `src/main/app.ts:301` |
| Stop hook → `stopCheck`                                   | `src/core/engines/claude/engine.ts:724-728`, `src/core/lead/lead-service.ts:1079`                                                  |
| Model and effort from settings                            | `src/main/app.ts:161-168`                                                                                                          |
| Messages held while it's busy                             | `src/core/agents/agent-manager.ts:1269-1306`                                                                                       |

---

## 5. Agents and their engines

```mermaid
flowchart TB
  AM["AgentManager<br/>create, send, deliver, ensureSession,<br/>pump events, permissions, archive"]
  Contract["EngineInfo contract<br/>checkLogin, capabilities,<br/>terminalCommand, start()"]
  subgraph Claude["ClaudeEngine"]
    Q["Agent SDK query()<br/>resume, canUseTool, hooks,<br/>MCP 'estate'"]
    Map1["ClaudeEventMapper<br/>SDK messages → AgentEvent"]
  end
  subgraph Agy["AntigravityEngine (read-only)"]
    ACP["ACP over stdio<br/>low-integrity copy of agy"]
    RO["readOnlyAnswer<br/>answers every prompt itself"]
  end
  Events["AgentEvent stream"]
  Store[("messages, agents,<br/>token_use")]
  Hub["EventHub → window"]
  Listeners["onTurnEnd, onPermissionPrompt,<br/>onUsage... → LeadService, TimeKeeper, Logins"]

  AM --> Contract
  Contract --> Claude & Agy
  Q --> Map1 --> Events
  ACP --> Events
  ACP --- RO
  Events --> AM
  AM --> Store
  AM --> Hub
  AM --> Listeners
```

- **The contract.** An engine says whether it's signed in, what it can do (structured chat, permission requests, interrupt, resume, app tools, Linear), how to open its own TUI in a terminal, and starts a session that yields `AgentEvent`s. Only the adapter knows its vendor's wire format.
- **Claude Code** runs through the Agent SDK's `query()`, with Papa's own user/project settings, streaming input, `resume` by session id, and a 200K auto-compact window. `canUseTool` refuses Linear writes from anyone but the majordomo and passes every other prompt to the app (`onPermission`), which holds it until Papa (or, where allowed, the majordomo) answers. A `PreToolUse` hook on Bash/PowerShell refuses long-running commands ([§11](#11-dev-servers-and-background-processes)). The session is stopped if Claude reports an API key instead of a subscription, or a bypass-permissions mode. Sign-in is checked with `claude auth status --json`.
- **Antigravity** runs `agy acp` as a separate process and speaks ACP over stdio. It runs a copy of `agy` labelled low integrity, so Windows itself stops writes, and the app answers each of its permission requests: reads and other shell commands yes; writes only in agy's own scratch folder; `gh`, `git push`, long-running commands, mode switches and unknown tools no. It gets no app tools and is never handed work, only asks and plans ([§6](#6-delegation-planning-the-queue-and-room-limits)). Before each of its turns the app fetches the room's repos for it.
- **Every spawned agent** gets its environment from `buildAgentEnv()`, which strips API keys and tokens (Anthropic key and auth token, OpenAI, Gemini, Google); Antigravity also loses GitHub tokens.
- **AgentManager** persists what each event means: session id and status on `agents`, text, tool cards and turn ends in `messages`, tokens in `token_use`. Each event is published to the window, and turn ends, prompts and usage go to in-process listeners. An engine at its concurrency cap (a setting) queues the message until a slot frees.

| Part                                                   | Where                                                                                                                                                                 |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EngineInfo`, `StartOptions`, `AgentSession`           | `src/core/engines/types.ts:51-78`, `:90-130`, `:157-175`                                                                                                              |
| `AgentEvent` union, read-only engines                  | `src/shared/agent-events.ts:74-121`, `:26`                                                                                                                            |
| Engines built                                          | `src/main/app.ts:123-128`                                                                                                                                             |
| Claude: options, `canUseTool`, hooks                   | `src/core/engines/claude/engine.ts:679-741`, `:693-700`, `:720-728`                                                                                                   |
| Claude: shell guard hook                               | `src/core/engines/claude/engine.ts:546-565`                                                                                                                           |
| Claude: event mapping, subscription check              | `src/core/engines/claude/mapper.ts:138-200`, `:204-215`, `:285-294`                                                                                                   |
| Claude: sign-in                                        | `src/core/engines/claude/cli.ts:14-27`, `src/core/engines/claude/login.ts:19-33`                                                                                      |
| Antigravity: process, low integrity, read-only answers | `src/core/engines/antigravity/engine.ts:62-64`, `:94-167`, `src/core/engines/antigravity/low-integrity.ts:170-198`, `src/core/engines/antigravity/read-only.ts:53-95` |
| ACP session handshake                                  | `src/core/engines/acp/session.ts:153-228`                                                                                                                             |
| `buildAgentEnv`                                        | `src/core/env.ts:5-19`, `:31-44`                                                                                                                                      |
| create / send / deliver / ensureSession                | `src/core/agents/agent-manager.ts:1213-1260`, `:1269-1306`, `:1426-1513`, `:2094-2203`                                                                                |
| Event handling and persistence                         | `src/core/agents/agent-manager.ts:2205-2372`, `addMessage` `:2414-2429`                                                                                               |
| Permission prompts                                     | `src/core/agents/agent-manager.ts:2176-2179`, `respondPermission` `:1806-1821`, majordomo's limits `:1003-1013`                                                       |
| Fetch before a read-only agent's turn                  | `src/core/agents/agent-manager.ts:2051-2085`                                                                                                                          |
| Names (plants, then a model-made pool)                 | `src/core/agents/agent-manager.ts:1138-1149`, `src/core/agents/name-pool.ts:137-171`                                                                                  |

---

## 6. Delegation, planning, the queue and room limits

```mermaid
flowchart TB
  D["delegate / plan<br/>(majordomo tool)"] --> Thread["find the thread<br/>issue's, or one named"]
  Thread --> Urgent["urgent? (Linear priority 1)"]
  Urgent --> Vet{"vet: the gates"}
  Vet -- "work without a chosen plan" --> Refuse["refused"]
  Vet -- "engine at its cap" --> Refuse
  Vet -- "agent busy / in terminal / blocked" --> Refuse
  Vet --> RoomWait{"room limit<br/>(issues in flight)"}
  RoomWait -- "urgent" --> Over["over: goes ahead"]
  RoomWait -- "full, or earlier work waits" --> Queue[("work_queue")]
  RoomWait -- "space" --> Crew{"free agent?"}
  Over --> Crew
  Crew -- yes --> HandOver
  Crew -- "none, crew short" --> NewAgent["new agent"] --> HandOver
  Crew -- "none, urgent and helpers allowed" --> Helper["helper agent"] --> HandOver
  Crew -- "none" --> Refuse
  HandOver["handOver<br/>switch to the issue's branch,<br/>write delegation, send task"]
  Queue --> Free["roomsChanged → announceFreeSlots"]
  Free -- "auto-start on" --> Start["startQueued"]
  Free -- "auto-start off" --> AskStart["ask Papa: Start X?"]
  AskStart -- "yes (Papa or start_queued)" --> Start
  Start --> D
```

- **Phases.** A hand-out is an `ask`, a `plan` or `work`. Only Claude agents take work. Work needs a plan Papa chose for that issue, unless the hand-out is marked `direct`.
- **Plans.** `plan` hands the task to one agent per ready engine (Claude and Antigravity), as a group: a free crew agent, else a new one, or a helper for an urgent issue. Once every planner is done, one report goes to the majordomo and the app raises the ask "Choose a plan for …". A plan counts as chosen only from Papa: writing in the plan's thread after the plans were shown, or answering or settling that ask. The majordomo may settle it only with Papa's own words quoted, and it can't answer its own ask. Steps Papa approved ahead of time (`merge`, `release`) are kept per issue in `issue_approvals`.
- **Limits.** Each room has a limit on issues in flight (its own, or the `rooms.issueLimit` setting). An issue that's Urgent in Linear skips the room limit, never the engine cap. Also capped: 10 tasks and 5 agents per goal.
- **The queue.** Work that can't start waits in `work_queue`. Whenever rooms, agents, sign-ins, terminals or the limits change, `roomsChanged` announces free slots: the queued work starts at once if `rooms.autoStartQueued` is on, otherwise the app asks Papa. Papa can start, drop or reorder queued work from the window too.
- **Branches.** A `work` hand-out with an issue branch (Linear's) switches the agent's worktree to it first ([§10](#10-rooms-worktrees-and-branches)).

| Part                                                        | Where                                                                                                                       |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `delegate` → `dispatch`                                     | `src/core/lead/lead-service.ts:733`, `:2732`                                                                                |
| `vet` (gates)                                               | `src/core/lead/lead-service.ts:2880-3000`; plan first `:2927-2930`; engine cap `:2937-2946`; per-goal caps `:2842`, `:2997` |
| `roomWait`, limit                                           | `src/core/lead/lead-service.ts:3067-3095`, `limitOf` `:2522`                                                                |
| Urgent                                                      | `src/core/lead/lead-service.ts:3782`                                                                                        |
| Free agent, new agent, helper                               | `src/core/lead/lead-service.ts:3551`, `:3579-3646`, `helperFor` `:3472`                                                     |
| `handOver`                                                  | `src/core/lead/lead-service.ts:3176-3273`; branch switch `:3200-3208`                                                       |
| `enqueue`, `announceFreeSlots`, `askToStart`, `startQueued` | `src/core/lead/lead-service.ts:3154`, `:2247-2266`, `:2276-2319`, `:2364`                                                   |
| `plan`, `askAll`, plan ask                                  | `src/core/lead/lead-service.ts:3309-3376`, `planAsk` `:5070-5099`                                                           |
| Plan chosen / answered                                      | `src/core/lead/lead-service.ts:3717`, `:3740`                                                                               |
| Approvals ahead of time                                     | `src/core/lead/lead-service.ts:1459-1462`                                                                                   |
| Queue IPC                                                   | `src/main/ipc.ts:113-131`                                                                                                   |

---

## 7. Flow: Papa writes → majordomo → tell_papa → thread

```mermaid
sequenceDiagram
  actor Papa
  participant W as Window
  participant M as Main (ipc.ts)
  participant AM as AgentManager
  participant C as Majordomo session (SDK)
  participant L as LeadService
  participant T as ThreadService
  participant DB as SQLite
  participant N as NeedsYouService

  Papa->>W: writes in the majordomo's chat
  W->>M: invoke agents.send
  M->>AM: send(leadId, text)
  alt majordomo mid-turn
    AM->>AM: hold it until the turn ends
  else free
    AM->>DB: save Papa's message
    AM->>C: start or resume session, send
  end
  C->>L: mcp__estate__tell_papa(thread, text, asks)
  L->>AM: tell(): save as the majordomo's message
  AM->>DB: messages
  L->>T: place(message, thread)
  T->>DB: message_links (in)
  L->>T: raise(question / notice)
  T->>DB: needs_you
  L->>T: asked(message, asks)
  T->>N: changed
  N->>W: threads-changed (via hub)
  N-->>Papa: OS notification, if not looking
  C->>AM: turn ends
  AM->>W: agent-event, message (via hub)
```

When Papa writes in a thread or answers an ask instead, the route starts at `threads.reply` / `asks.answer`. The ask is marked in hand, and `ThreadService` sends it on with a preface naming the thread and the ask. A majordomo's or the app's ask goes to the majordomo; an agent's goes to that agent, or to its live prompt. The ask closes once the message went. Papa's messages in the majordomo's chat are placed into threads by the majordomo itself, with `place_message`, which can also settle asks.

| Step                           | Where                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `agents.send` IPC              | `src/main/ipc.ts:136-137`                                                                                |
| Hold while busy, deliver       | `src/core/agents/agent-manager.ts:1269-1306`, `:1426-1513`                                               |
| `tell_papa`                    | `src/core/lead/lead-service.ts:1101-1290`; save `:1246`, place `:1249`, raise `:1259`, link `:1264-1265` |
| `agents.tell`                  | `src/core/agents/agent-manager.ts:897`                                                                   |
| Turn-ending tool               | `src/core/engines/claude/engine.ts:332-337`                                                              |
| `place_message`, settle        | `src/core/lead/lead-service.ts:1293`, `:1454-1467`; `src/core/threads/thread-service.ts:347-366`         |
| Reply / answer from the window | `src/main/ipc.ts:168`, `:174-178`; `src/core/threads/thread-service.ts:409-450`, `:524-535`              |
| Where an answer goes           | `src/core/lead/lead-service.ts:1870-1918`                                                                |
| Publishing, notifications      | `src/core/notify/needs-you.ts:118-184`                                                                   |

---

## 8. Flow: delegate → agent runs → report back

```mermaid
sequenceDiagram
  participant C as Majordomo session
  participant L as LeadService
  participant AM as AgentManager
  participant E as Agent's engine session
  participant DB as SQLite
  participant TK as TimeKeeper

  C->>L: mcp__estate__delegate(room, issue, task)
  L->>L: vet gates, roomWait, pick agent
  alt room full
    L->>DB: work_queue
    L-->>C: queued
  else go
    L->>AM: useBranch(agent, issue branch)
    L->>DB: delegations row (queue row removed)
    L->>AM: send(agent, task, from majordomo)
    AM->>E: start or resume, send
    L-->>C: handed out
  end
  loop while it works
    E-->>AM: AgentEvents
    AM->>DB: messages, status
    AM-->>TK: status (agent time)
  end
  E-->>AM: turn_end
  AM->>L: onTurnEnd → turnEnded
  L->>DB: delegations.finish
  L->>DB: lead_news (report)
  L->>AM: send(lead, report, from agent)
  AM->>C: report arrives as a message
  Note over L,TK: on delivery: TimeKeeper.waitsOnPerson, plan ask for plans
  C->>L: next turn ends → toldAll
  L->>DB: delete lead_news, place in thread
```

- A report is first stored in `lead_news`, and only removed once the majordomo's turn that read it ends, so a crash or quit can't lose it: `resendLost` sends any left at the next start. The same path carries other worker news (`finished` background work, `more`, `exchange`).
- A task whose turn ended with background work still running is held. If that work is still running at the 30-minute check, the task is reported anyway, and the work's result follows later as `finished` news.
- An agent's reply with a `Needs an answer:` line becomes a `question` ask in the task's thread, owned by that agent.
- Permission prompts and session errors reach the majordomo by plain messages too (`tellLead`).

| Step                                                  | Where                                                                                            |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `handOver`                                            | `src/core/lead/lead-service.ts:3176-3273`                                                        |
| Turn end → listeners                                  | `src/core/agents/agent-manager.ts:2291-2307`, `emitTurnEnd` `:2002-2005`                         |
| LeadService listens                                   | `src/core/lead/lead-service.ts:607-621`, `turnEnded` `:4034`, `close` `:4068-4087`               |
| `report`, `pass`, `sendNews`                          | `src/core/lead/lead-service.ts:4883-4959`, `:4965`, `:4971-5000`                                 |
| `toldAll`, `resendLost`                               | `src/core/lead/lead-service.ts:5022`, `:5110`; called at `src/main/app.ts:370`                   |
| Held background work, long-running report, `finished` | `src/core/lead/lead-service.ts:4316`, `:4565`, `:4522`; `src/core/agents/background-watch.ts:10` |
| `Needs an answer:` → ask                              | `src/shared/needs-answer.ts:20`, `src/core/lead/lead-service.ts:4802-4825`                       |
| Prompts, errors, other news                           | `src/core/lead/lead-service.ts:3962-4001`, `:4837-4876`                                          |
| `lead_news` kinds                                     | `src/core/db/index.ts:3333-3347`                                                                 |

---

## 9. Threads, asks and Needs-you

```mermaid
flowchart LR
  subgraph Raisers["Who raises asks"]
    TP["majordomo: tell_papa<br/>question / notice"]
    NA["agent reply:<br/>'Needs an answer:' line"]
    PP["permission prompt"]
    PA["app: choose a plan,<br/>start queued work"]
    CR["app: crew offer<br/>(agents to spare)"]
  end
  TS["ThreadService<br/>raise, place, settle,<br/>answer, dismiss, reply"]
  subgraph Tables["SQLite"]
    Th[("threads")]
    Asks[("needs_you<br/>(asks)")]
    Links[("message_links")]
    Msg[("messages")]
  end
  NY["NeedsYouService<br/>publishes, notifies, badge"]
  Win["Window: Needs-you,<br/>thread view, chats, room cards"]
  Peers["LeadService peers<br/>toAgent / toMajordomo"]

  TP & NA & PP & PA --> TS
  CR --> NY --> TS
  TS --> Th & Asks & Links
  Links -.-> Msg
  TS -- changed --> NY -- "threads-changed,<br/>thread-links-changed" --> Win
  Win -- "asks.answer / asks.dismiss /<br/>threads.reply" --> TS
  TS -- "answer goes to" --> Peers
```

- **A thread** is about one issue, or has its own title, or is a room's crew thread. A thread with no issue that later gets one takes that issue, or, if the issue already has a thread, is merged into it, and `thread_merges` keeps the old id resolving.
- **An ask** is a row in `needs_you`, of kind `question`, `permission`, `crew` or `notice`, owned by an agent, the majordomo or the app. There's no separate "decision" table.
- **Thread messages are links**, not copies: `message_links` ties any chat message (the majordomo's, an agent's report, Papa's) to a thread or ask, by role (`in`, `asks`, `updates`, `answers`, `settles`, `details`), optionally to part of the message.
- **Who it waits on** is worked out, not stored: an agent's ask waits on the majordomo until the majordomo puts it to Papa (unless only Papa may answer it, like a plan); a majordomo's or the app's ask whose answer is already in hand waits on the majordomo too; everything else waits on Papa. An ask whose answer is on its way is "in hand".
- **Answers.** Questions and permission asks are answered; notices are marked seen ("Got it"); crew offers are kept or archived. Asks also close on their own once moot (the agent is gone, the prompt closed, the queued work started).
- **Notifications.** NeedsYouService raises an OS notification when an ask starts waiting on Papa (unless Papa is looking at that thread), on a majordomo error, and when an agent's own turn ends or fails, unless that's handed-out work the majordomo will hear about. Do-not-disturb holds them and sends one summary once it ends (checked every minute and when the setting changes). The window sends the waiting count back for the taskbar badge.

| Part                                | Where                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Tables                              | `src/core/db/migrations/031_threads.sql:16-88`, `036_thread_merges.sql:5-9`                                                           |
| Ask payloads                        | `src/shared/threads.ts:75-106`                                                                                                        |
| Repos                               | `src/core/db/index.ts:3401-3501` (threads), `:3534-3600` (asks), `:3626-3698` (links)                                                 |
| Raise, place, settle, answer, reply | `src/core/threads/thread-service.ts:307-326`, `:335`, `:347-366`, `:409-450`, `:524-535`                                              |
| Waits on whom, in hand              | `src/core/threads/thread-service.ts:106-117`, `waiting` `:207-216`                                                                    |
| Merge                               | `src/core/threads/thread-service.ts:289-296`, `src/core/db/index.ts:3459-3490`                                                        |
| Moot asks                           | `src/core/threads/thread-service.ts:373`, `src/core/lead/lead-service.ts:1956-1970`                                                   |
| Crew offers                         | `src/core/notify/needs-you.ts:404-422`                                                                                                |
| Publishing and notifications        | `src/core/notify/needs-you.ts:118-184`, `:290-315`, DND `:452-471`                                                                    |
| OS notification, badge              | `src/main/notifier.ts:16-50`                                                                                                          |
| Views and store                     | `src/renderer/needs-you/NeedsYouView.tsx:332-333`, `src/renderer/threads/ThreadView.tsx:34-42`, `src/renderer/store/threads.ts:32-70` |

---

## 10. Rooms, worktrees and branches

```mermaid
flowchart TB
  Room["Room<br/>repo: one git repo<br/>workspace: a folder + attached repos"]
  Agent["Agent (in a room)"]
  RepoWT["worktree<br/>&lt;data&gt;/worktrees/&lt;room&gt;/&lt;agent&gt;<br/>branch estate/&lt;agent&gt;"]
  WsWT["one worktree per attached repo<br/>&lt;data&gt;/worktrees/&lt;room&gt;/&lt;agent&gt;/&lt;repo&gt;<br/>made before the session starts"]
  Switch["useBranch → switchWorktreeBranch<br/>clean worktree only, fetch, switch or create"]
  Archive["archive: stop, stop its processes,<br/>git worktree remove (branch kept)"]

  Room -- "repo room: on create" --> RepoWT
  Room -- "workspace room" --> WsWT
  Agent --- RepoWT
  Agent --- WsWT
  RepoWT -- "work hand-out with<br/>Linear's branch name" --> Switch
  Agent --> Archive
```

- A **room** is added from the window: a repo room must be a git repo; a workspace room is any folder with git repos attached. A room may name a Linear initiative or project as its source of issues, and has its own issue limit and dev server settings.
- A **repo room's** agent gets its worktree when it's created (`git worktree add -b estate/<name>`). A **workspace room's** agent gets one per attached repo just before its session starts, passed as extra directories.
- **Switching to an issue's branch** happens on a work hand-out, for repo-room agents only (workspace agents are told the branch name). It refuses a worktree with uncommitted changes or a branch another agent holds, stops and restarts the agent's dev servers around it, fetches the branch if only the remote has it, or creates it from the remote's default branch.
- The app's own git changes to one repo run one at a time.
- **Removing a room** stops its agents and dev servers and removes only clean worktrees; ones with changes stay on disk.

| Part                                | Where                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| Room model, tables                  | `src/shared/models.ts:15-39`, `src/core/db/migrations/001_init.sql:4-17` (+ `009`, `013`, `014`) |
| Room checks                         | `src/core/rooms/room-registry.ts:11-22`, `:53-67`, `:124-167`                                    |
| Worktree on create                  | `src/core/agents/agent-manager.ts:1236-1253`, `src/core/rooms/worktrees.ts:98-114`, `:162`       |
| Workspace worktrees                 | `src/core/agents/agent-manager.ts:588-698`, `src/core/rooms/worktrees.ts:120-144`                |
| Branch switch                       | `src/core/agents/agent-manager.ts:748-780`, `src/core/rooms/worktrees.ts:329-407`                |
| One git change at a time per repo   | `src/core/rooms/worktrees.ts:38-59`                                                              |
| Archive, remove room                | `src/core/agents/agent-manager.ts:1655-1702`, `:1711-1742`                                       |
| Open a room in Explorer / an editor | `src/main/open-room.ts:12-45`                                                                    |

---

## 11. Dev servers and background processes

```mermaid
flowchart LR
  AgentS["Agent session"] -- "mcp__estate__dev_server<br/>(asks per permission mode)" --> DS
  AgentS -- "Bash: npm run dev..." --> Guard["serve-guard<br/>PreToolUse hook: refused,<br/>use dev_server"]
  LeadS["Majordomo"] -- "start / stop / list_dev_servers" --> DS
  Win["Window"] -- "devServers.*" --> DS
  DS["DevServerService<br/>pick Node, port, spawn,<br/>wait till ready, logs"]
  DS --> Proc["child process<br/>(env from buildAgentEnv + PORT)"]
  DS --> T[("dev_servers<br/>for crash cleanup")]
  Jan["Janitor sweep<br/>kills orphans under worktrees"]
  Term["TerminalService<br/>engine's TUI in node-pty"]
  Win -- "terminal.*" --> Term
  Kill["killTree<br/>taskkill /T /F"]
  DS & Jan --> Kill
```

- **Servers are the app's to run.** Agents can't start a long-running command from their shell: a `PreToolUse` hook refuses dev servers, watchers and the like, and points workers at the `dev_server` tool. The app picks the Node version (room setting, `.nvmrc`, the machine's, or the newest that fits `engines.node`), picks the port (the room's fixed port, or the next free one), spawns the command, waits until the port answers or a line matches, and keeps the last 300 lines of output with secrets hidden.
- **Cleanup.** The `dev_servers` table is only for cleanup after a crash, at the next start. The janitor kills processes left running from a worktree whose parent is gone. It has no timer: it sweeps at startup, when a worktree or room is released, when a session ends, when background work ends and when a task closes. Quitting stops every server at once.
- **Waits.** While an agent waits on background work, the app checks whether that work is just a server listening, so that time isn't counted as waiting ([§12](#12-timekeeping-and-what-goes-to-harvest)). Background work still running after 30 minutes is reported to the majordomo.
- **Terminals** run the engine's own TUI (`claude --resume …`) in a pseudo-terminal. While it's open, the agent's chat session is stopped and the agent takes no work.

| Part                             | Where                                                                                                                |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `dev_server` tool                | `src/core/dev/worker-tools.ts:37-131`, wired `src/main/app.ts:287`                                                   |
| Majordomo's dev server tools     | `src/core/lead/lead-service.ts:2009-2054`                                                                            |
| Spawn, readiness, logs, stop     | `src/core/dev/dev-servers.ts:175-217`, `:620-726`, `:859-942`                                                        |
| Command and port defaults        | `src/core/dev/dev-config.ts:12-37`, `:91-128`                                                                        |
| Node choice                      | `src/core/dev/node-versions.ts:131-180`                                                                              |
| Crash cleanup, table             | `src/core/dev/dev-servers.ts:566-596`, `src/core/db/migrations/030_dev_server_names.sql:5-16`                        |
| Shell guard                      | `src/core/dev/serve-guard.ts:9-180`, `src/core/engines/claude/engine.ts:546-565`                                     |
| Janitor                          | `src/core/dev/janitor.ts:39-75`, triggers `src/main/app.ts:246-299`                                                  |
| Process scan, orphans, kill tree | `src/core/util/processes.ts:563-589`, `src/core/util/kill-tree.ts:96-200`                                            |
| Waits, long-running watch        | `src/core/agents/waits.ts:17-185`, `src/core/agents/background-watch.ts:10-33`                                       |
| Terminals                        | `src/core/terminal/terminal-service.ts:27-129`, `src/main/pty.ts:7-37`, `src/core/agents/agent-manager.ts:1827-1865` |

---

## 12. Timekeeping and what goes to Harvest

```mermaid
flowchart TB
  subgraph Sources["What's counted"]
    AS["agent status events<br/>working / waiting"]
    PA["Papa's activity<br/>ui.activity, what's open"]
    UAT["UAT timer"]
    Away["time away<br/>(gap over 30 min) → Papa says"]
    Adj["manual adjustments"]
  end
  TK["TimeKeeper"]
  IT[("issue_time<br/>spans per issue")]
  PT[("person_time<br/>no issue: desk, business...")]
  Done{"Done<br/>Papa's button or<br/>majordomo's issue_done"}
  Entry[("issue_entries<br/>lines per month")]
  Held{"held?<br/>(majordomo's Done)"}
  Wait["wait until Papa is back<br/>and has answered away time"]
  Send["text to the majordomo:<br/>log X h on date"]
  Lead["Majordomo"]
  H["Harvest<br/>(claude.ai connector)"]
  Back["harvest_logged<br/>entry ids saved"]

  AS & PA & UAT & Away & Adj --> TK
  TK --> IT & PT
  Done --> TK --> Entry --> Held
  Held -- yes --> Wait --> Send
  Held -- no --> Send
  Send --> Lead --> H
  Lead --> Back --> Entry
```

- **Spans.** Time is stored as spans (`[start, end]`) in `issue_time`, by source: `agent`, `person`, `uat` or `away`. An agent counts while it's working; while it waits on background work it counts as waiting, and the part where that work was only a server listening is taken off. The majordomo counts only on the issues its current reply is about. Papa's own time counts from their activity in the window; time on no issue goes to `person_time`.
- **Desk time.** Agent-only minutes bill only while Papa is at the desk (plus a fading 30-minute tail), split across the issues with agents running.
- **Away time.** A gap over 30 minutes becomes a "time away" that Papa places: on an issue, as desk time, as UAT, or not at all.
- **Done** closes the issue's open spans into an `issue_entries` row, one line per calendar month, rounded to hundredths of an hour.
- **Held Done.** A Done from the majordomo (or after an earlier held one) is held: it's logged only once Papa has been seen since, any time away over it is answered, and messages before it are placed.
- **Harvest.** The app never calls Harvest. It sends the majordomo a message listing what to log (a new entry, an update to an existing one unless invoiced, or hours to take off), with the issue title and URL as notes. The majordomo logs it through Papa's claude.ai Harvest connector, then reports the entry ids back with `harvest_logged`. Its entry updates run without asking, each with a heads-up note giving the hours before (from the session's last Harvest read of that entry) and after; deleting an entry asks Papa. Unsent entries are resent at the next start. The Harvest project and task are the majordomo's choice, from its prompt; no app code picks them.
- **Business time.** On Papa's first activity each day, time on no issue is handed over per client, one line per month (under 0.1 h waits for the month's end).
- **App closed.** The app records when it last ran and when it was closed; closed time is taken out of presence and away time.

| Part                                           | Where                                                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Spans, joins, rounding, desk time, month lines | `src/core/time/spans.ts:30-92`, `:213-323`, `:330-384`                                          |
| Agent status → time                            | `src/core/time/time-keeper.ts:90`, `:1600-1621`                                                 |
| Papa's activity, away                          | `src/core/time/time-keeper.ts:626-651`, `src/core/time/person-time.ts:118-159`                  |
| Save, app ran / closed                         | `src/core/time/time-keeper.ts:200-247`, `src/core/db/index.ts:2177-2206`                        |
| Waiting on a server taken off                  | `src/core/time/time-keeper.ts:184-191`, `src/core/db/index.ts:1443-1463`                        |
| `done`, held, `logHeld`                        | `src/core/time/time-keeper.ts:1311-1387`, `:1398-1434`                                          |
| What's sent, sending                           | `src/core/time/time-keeper.ts:1701-1817`, `send` `:1559-1567`, `resendUnsent` `:1488-1500`      |
| Business hand-over                             | `src/core/time/time-keeper.ts:1510-1533`                                                        |
| `issue_done`, `harvest_logged`                 | `src/core/lead/lead-service.ts:902-950`                                                         |
| Harvest connector for the majordomo only       | `src/core/engines/claude/engine.ts:86-103`, `:302-313`, `src/core/agents/agent-manager.ts:2175` |
| Repos                                          | `src/core/db/index.ts:1273-2580` (`IssueTimeRepo`), `:2643` (`PersonTimeRepo`)                  |

`src/core/time/server-time.ts` and `server-fix.ts` are a one-off data fix run by `scripts/fix-server-time.mjs`, not by the app.

---

## 13. The database and its migrations

One SQLite file, `<data folder>/estate.sqlite`, opened with better-sqlite3 (WAL, foreign keys on). `src/core/db` is the only code that runs SQL; each table has a repo class there.

```mermaid
flowchart LR
  subgraph RA["Rooms and agents"]
    rooms --- room_repos
    agents --- agent_repo_worktrees
    name_pool
  end
  subgraph MJ["Majordomo and delegation"]
    delegations
    work_queue
    issue_approvals
    lead_news
  end
  subgraph TH["Threads and asks"]
    threads --- thread_merges
    needs_you["needs_you (asks)"]
    message_links
  end
  subgraph MS["Chat"]
    messages
    token_use
  end
  subgraph TM["Time"]
    issues --- issue_time
    issues --- issue_entries
    person_time
    business_entries
    person_responses
    time_away
    presence
    uat_timer
    app_ran
    app_closed
  end
  subgraph OT["Other"]
    dev_servers
    settings
    schema_migrations
  end

  rooms --- agents
  agents --- messages
  agents --- delegations
  threads --- needs_you
  threads --- message_links
  message_links -.-> messages
  delegations -.-> threads
  issues --- threads
```

| Area             | Table                                                 | Created in                      | Repo (`src/core/db/index.ts`) |
| ---------------- | ----------------------------------------------------- | ------------------------------- | ----------------------------- |
| Rooms and agents | `rooms`, `room_repos`                                 | 001                             | `RoomRepo` `:295`             |
|                  | `agents`                                              | 001 (rebuilt 003)               | `AgentRepo` `:412`            |
|                  | `agent_repo_worktrees`                                | 018                             | `AgentRepo` `:433-453`        |
|                  | `name_pool`                                           | 017                             | `NamePoolRepo` `:3240`        |
| Chat             | `messages`                                            | 001                             | `MessageRepo` `:524`          |
|                  | `token_use`                                           | 010                             | `TokenUseRepo` `:3103`        |
| Majordomo        | `delegations`                                         | 003                             | `DelegationRepo` `:752`       |
|                  | `work_queue`                                          | 009                             | `WorkQueueRepo` `:3001`       |
|                  | `issue_approvals`                                     | 021                             | `ApprovalRepo` `:3280`        |
|                  | `lead_news`                                           | 027                             | `LeadNewsRepo` `:3344`        |
| Threads          | `threads`                                             | 031                             | `ThreadRepo` `:3401`          |
|                  | `thread_merges`                                       | 036                             | `ThreadRepo`                  |
|                  | `needs_you` (asks)                                    | 004 (rebuilt 031)               | `AskRepo` `:3534`             |
|                  | `message_links`                                       | 026 (rebuilt 031)               | `ThreadLinkRepo` `:3626`      |
| Time             | `issues`, `issue_time`, `issue_entries`               | 007                             | `IssueTimeRepo` `:1273`       |
|                  | `uat_timer`                                           | 022                             | `IssueTimeRepo`               |
|                  | `presence`, `time_away`                               | 023                             | `IssueTimeRepo`               |
|                  | `app_ran`, `app_closed`                               | 038, 039                        | `IssueTimeRepo`               |
|                  | `person_time`, `business_entries`, `person_responses` | 024 (`person_time` rebuilt 032) | `PersonTimeRepo` `:2643`      |
| Other            | `dev_servers`                                         | 013 (rebuilt 030)               | `DevServerRepo` `:3205`       |
|                  | `settings` (key / JSON value)                         | 001                             | `SettingsRepo` `:677`         |
|                  | `schema_migrations`                                   | `migrate()`                     | —                             |

- **Migrations** are `src/core/db/migrations/NNN_*.sql`, bundled at build time, applied on every open in name order, each in its own transaction, and recorded in `schema_migrations`. Markers in a file can turn foreign keys off (with a check before commit), back the database up first (`VACUUM INTO` a dated copy beside it), or split the file so a code step runs mid-transaction. Code steps: 031 (normalise issue ids, backfill threads), 032 (backfill presence), 034 (a December Harvest alignment, skipped and retried if its input file isn't there or doesn't match the database), 037 (backfill logged desk time).
- **Run-once fixes** outside migrations (`runOnce`) are recorded in the same table.

| Part                          | Where                                    |
| ----------------------------- | ---------------------------------------- |
| Open, pragmas, read-only open | `src/core/db/index.ts:88-102`            |
| Migration bundle, `migrate`   | `src/core/db/index.ts:81-85`, `:174-219` |
| Code steps                    | `src/core/db/index.ts:144-157`           |
| `runOnce`                     | `src/core/db/index.ts:114-121`           |
| Backup                        | `src/core/db/backup.ts:49-64`            |
| All repos                     | `src/core/db/index.ts:3735-3755`         |

---

## 14. Linear, Harvest and GitHub

```mermaid
flowchart LR
  subgraph App["The app (main process)"]
    LinS["LinearService<br/>MCP client, read scope"]
    GhP["prLinks: gh pr list<br/>in each worktree"]
    Upd["updater"]
  end
  subgraph LeadSess["Majordomo's Claude session"]
    LC["claude.ai Linear connector<br/>writes: save_issue, save_comment,<br/>attachments (ask first otherwise)"]
    HC["claude.ai Harvest connector<br/>log_time, update_time_entry + reads"]
  end
  subgraph Agents["Agents' sessions"]
    LR["claude.ai Linear: read only"]
  end
  Linear[("Linear<br/>mcp.linear.app")]
  Harvest[("Harvest")]
  GitHub[("GitHub")]
  Sec[("linear-sign-in.bin<br/>safeStorage")]

  LinS -- "OAuth PKCE,<br/>list_issues, get_issue..." --> Linear
  LinS --- Sec
  LC --> Linear
  LR --> Linear
  HC --> Harvest
  GhP -- "gh's own sign-in" --> GitHub
  Upd -- "releases, no auth" --> GitHub
```

- **Linear, read by the app**: through Linear's hosted MCP server with the MCP SDK client, signed in by OAuth (PKCE, a one-off local callback server), with the tokens encrypted by Electron's `safeStorage` in the data folder. It reads room sources (initiatives, projects), a room's issues with their git branch names, priority (for urgent work), issue briefs for hand-outs, project names for time, and PR attachments.
- **Linear, written**: only by the majordomo, through Papa's claude.ai Linear connector. Agents' sessions refuse every Linear write, by settings and in `canUseTool`. When the majordomo adds a Linear comment or attachment that names an issue, the app saves a heads-up note in that issue's thread. Harvest entry updates get a heads-up note too, through the same list (`HEADS_UP`) and hook.
- **Harvest**: no client, key or token in the app; see [§12](#12-timekeeping-and-what-goes-to-harvest).
- **GitHub**: the app runs `gh pr list --head <branch>` in each in-flight worktree to show PRs Linear hasn't linked yet, using whatever `gh` is signed in as. Updates come from GitHub releases without auth ([§15](#15-updates-and-releases)). Agents push and open PRs with their own `git`/`gh`, under Papa's rules, not through app code.

| Part                              | Where                                                                                                                       |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Linear MCP client, scope, sign-in | `src/core/linear/linear-service.ts:36-38`, `:478-492`, `:516-651`                                                           |
| Linear reads                      | `src/core/linear/linear-service.ts:162-186`, `:240-433`                                                                     |
| Linear secrets                    | `src/main/linear-secrets.ts:10-37`, wired `src/main/index.ts:119`                                                           |
| Linear IPC                        | `src/main/ipc.ts:87-105`                                                                                                    |
| Project names poller              | `src/core/linear/project-names.ts:9-43`, `src/main/app.ts:374-381`                                                          |
| Connector allow / deny lists      | `src/core/engines/claude/engine.ts:86-313`                                                                                  |
| Linear and Harvest heads-up       | `src/core/engines/claude/engine.ts:568-616`, `src/core/engines/claude/harvest-entries.ts`, `src/core/agents/heads-up.ts:70` |
| `gh pr list`                      | `src/core/linear/linear-service.ts:653-671`, `prLinks` `:365-396`                                                           |

---

## 15. Updates and releases

```mermaid
flowchart LR
  Dev["merge to main,<br/>bump version + CHANGELOG"] --> Tag["push tag vX.Y.Z"]
  Tag --> WF["release.yml (windows-latest)<br/>tag = package.json version, on main,<br/>typecheck, lint, test"]
  WF --> Forge["electron-forge publish<br/>Squirrel installer, draft release"]
  Forge --> Rel[("GitHub release<br/>made public last")]
  App["installed app<br/>every 10 min"] -- "RELEASES file" --> Rel
  App -- "newer? Squirrel autoUpdater<br/>downloads it" --> Rel
  App --> Ready["ready → Papa restarts<br/>quitAndInstall"]
```

- Updates run only in the packaged Windows app. Every 10 minutes it reads the latest release's `RELEASES` file and compares versions. When there's a newer one, Electron's Squirrel `autoUpdater` downloads it from that version's release, and the window shows its progress. It installs when Papa restarts.
- A release is built by `.github/workflows/release.yml` on a pushed `v*` tag. The tag must match `package.json` and be on `main`. The release is published as a draft, then made public once every file is up, so it only becomes "latest" whole.
- `ci.yml` runs typecheck, lint, tests and a package build on Windows and Linux for pushes to main and PRs (skipping changes that only touch docs); `real-data.yml` (and the git hooks in `scripts/hooks`) check that no real data is committed.

| Part                            | Where                                                |
| ------------------------------- | ---------------------------------------------------- |
| Update source, gating           | `src/main/updates.ts:13-56`, `src/main/app-id.ts:10` |
| Check cycle, Squirrel, progress | `src/main/updater.ts:12`, `:98-101`, `:120-200`      |
| Update IPC, status event        | `src/main/ipc.ts:288-290`, `src/main/index.ts:151`   |
| Makers, publisher               | `forge.config.mts:35-53`                             |
| Release workflow                | `.github/workflows/release.yml`                      |
| Release steps                   | `README.md:29-34`                                    |

---

## Open questions

What reading the code didn't settle:

1. **Where the Claude SDK keeps its own session files.** The app stores its own transcript in `messages` and resumes by session id; where Claude Code saves the session itself is its default, which this code doesn't set.
2. **Which Harvest project and task time goes to.** Chosen by the majordomo from its prompt and Papa's instructions (`src/core/agents/agent-manager.ts:202`), not by app code. What's logged depends on the model following them.
3. **Linux and macOS builds.** `forge.config.mts` lists ZIP, DEB and RPM makers, but releases are built only on Windows and updates only run on Windows. What a release contains beyond the Windows installer wasn't checked.
4. **Exact invoiced/rework bookkeeping** (`IssueTimeRepo.settle`, `keepInvoiced`) and how leftover Papa time is finally placed (`src/core/time/person-time.ts:260-493`) are summarised here, not traced line by line.
