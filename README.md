# Two Maggots Estate

A local Windows desktop app for running several coding agents at once. Agents live in rooms (a repo or a workspace folder); you chat with each one, its tool calls run in auto mode (a classifier approves them and asks you when it can't tell), and you can interrupt or steer it mid-task.

Agents run on **your own subscription login**: Claude Code or Google's Antigravity CLI. The app never uses API billing: it strips `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` and friends from every agent's environment, and refuses to start agents if Claude reports an API-key login or Antigravity reports no Google plan.

Build spec: [BUILD_SPEC.md](BUILD_SPEC.md). Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Setup

You need:

- **Node.js 24** and npm.
- **Claude Code** installed and logged in with your Claude account: run `claude`, then `/login`. Check with `claude auth status`.
- Optionally, the **Antigravity CLI** (`agy`), signed in with your Google account: run `agy` once and sign in. Check with `agy usage`. To stop Google using your Antigravity interactions, turn off **Enable Telemetry** in `agy`'s `/config` (it's saved with your Google account). The app also starts its chat agents with `--disable-telemetry`.
- **No C++ build tools.** `better-sqlite3` (13+) and `node-pty` (1.1+) ship N-API prebuilt binaries that load in Electron as they are. If a future upgrade drops those prebuilds, install the Visual Studio "Desktop development with C++" workload and Python, then remove `onlyModules: []` from `forge.config.mts`.

```
npm install
npm run check:native   # confirms the native modules load inside Electron
npm start
```

### Installing it

Download `TwoMaggotsEstateSetup.exe` from the [latest release](https://github.com/kndshein/two-maggots-estate/releases/latest) and run it. It installs for your user only (no admin): it goes to `%LOCALAPPDATA%\two_maggots_estate`, adds Start Menu and desktop shortcuts, and starts the app. Uninstall it from Windows' Apps settings. (`npm run make` builds the same installer locally, at `out/make/squirrel.windows/x64/`.)

- **Updates:** the installed app checks for a new release when it starts and every 10 minutes after, through Electron's free update service (update.electronjs.org), and downloads it in the background. Then the status bar shows **↑ Restart to update**. Click it to restart into the new version: like quitting, that stops any agent mid-reply. Or carry on and quit as usual; the next start is the new version. Under `npm start` it never checks. Each update puts the desktop shortcut back if you deleted it (the Squirrel installer remakes shortcuts on update).
- **Releasing a version:** set `version` in `package.json`, add its section to the changelog, and merge into `main`. Then tag that commit and push the tag:

  ```
  git tag v0.11.0
  git push origin v0.11.0
  ```

  The **Release** workflow checks the tag matches `package.json` and is on `main`, runs the checks, builds the installer, uploads it to a draft release, and publishes the release once every file is up. Installed copies usually pick it up within half an hour: the update service caches what it has seen for a while, the app checks every 10 minutes, then it downloads.

- Clicking a notification only brings the app back when it's installed: Windows needs the Start Menu shortcut to know what to start. Under `npm start`, a click opens a bare Electron window instead.
- The installed app uses your installed `claude`. It doesn't bundle its own copy (that would add 400 MB).
- The installer isn't code-signed, so Windows SmartScreen warns the first time: choose **More info**, then **Run anyway**. It also still has Electron's default icon.
- Only one copy runs per data folder. Starting it again brings the open window forward, and shows Needs you if anything is waiting.

## Using it

1. The **Majordomo** at the top of the sidebar is open by default. Give it a goal and it plans first, then works:
   - **Plan:** a Claude agent and an Antigravity agent in the room each plan the goal on their own (Antigravity only ever plans and researches).
   - **Compare:** both plans reach the Majordomo whole, once (only one over 40,000 characters is cut, and it's told so). When both are in, it shows what they agree on once, and where they differ, each side by name. Ask questions, and it sends each to the agent whose plan it's about.
   - **Work:** when you choose, only the Claude agent that planned it does the work. If you chose its own plan, the Majordomo just tells it to go ahead, with the changes you asked for, rather than sending the plan back. The app enforces this: work goes only to Claude agents, and only after you've replied to the Majordomo's comparison of the plans. The exception is a short, direct command, which the Majordomo decides counts as one.
   - It may answer a tool prompt for you on work it handed out to an agent in auto mode: it hears about those, and the agent's chat says it answered, and why. It never approves a plan, and leaves to you: an agent asking to go ahead with its plan, the prompts of a planner or of an agent answering its question, prompts from your own `ask` rules, questions only you can answer, Linear and Harvest actions, and agents not set to **Auto**. Work starts only after you've replied to a plan.
   - **One message at a time:** while the Majordomo is replying, **Enter** queues your message (and reports from agents and the app queue too). When the reply ends, the next goes in: each of your messages gets a reply of its own, in order, while reports waiting together go in as one, up to your next message (each still shows as its own card). The queue shows under the chat; **×** takes a message back to edit. **Ctrl+Enter** sends now instead: the reply under way stops (cancelling any prompt or question it was waiting on), and yours goes next, ahead of the queue. **Esc** twice stops the reply, and the queue carries on.
   - **New session** in the Majordomo's chat header (or "New Majordomo session" in **Ctrl+K**) starts it on a fresh Claude session, after asking. The chat stays on screen, but the Majordomo forgets the conversation and starts with a short summary of the work under way: rooms, open issues and their plans, tasks running or waiting on background work, and queued work. Use it when a long conversation makes each reply slow or costly. Not while it's replying.
   - When its comparison of the plans is ready, **Needs you** gets a **Plans ready** item (with a notification) until you reply.
   - **Linear:** name a Linear issue in the goal and the Majordomo looks it up. Work then happens on Linear's branch for it, and the Majordomo moves the issue to In Progress, if it hasn't started yet, when it starts in a room: at its first plan there, or its first work if it had no plan. Status names differ between teams (done may be "Completed"), so it uses each team's own.
   - **Time per issue:** the app keeps it, and it shows in the **Time** tab and under the chat header of the agent on it (● while an agent is working on it). What counts:
     - an agent working on the issue (not while it waits on a permission prompt), and the Majordomo's replies about it (to its report on the issue, or to your message about it), not its other replies;
     - you, while the window is in front and the issue's chat is open: an agent's on it, or the Majordomo's while the issue waits on you (from when the Majordomo hears back about it until your next message about it);
     - your messages about the issue.
     - A gap with no activity counts only if someone was active again within 10 minutes; otherwise the time stops at the last activity. Different issues worked on at once each get their full time; overlapping work on one issue counts once.
   - The **Time** tab in the sidebar shows today's total, every open issue with buttons to add or take off 5, 10 or 15 minutes by hand (for time the app can't see, like a call) and to mark it **Done**, and what's been handed to the Majordomo to log, one line per day. Each agent's chat shows the issue it's on, with its time, under the header. When an issue is done (from that button, or when the Majordomo sets it to Done in Linear or you tell it so), the Majordomo logs its time to Harvest, one entry per day worked. Work on it after that is rework: kept and logged as an entry of its own. Harvest runs one timer at a time, so time is logged afterwards instead of with timers.
   - **Tokens:** the bottom of the **Time** tab shows the tokens agents used today and in the last 7 days, in all and per agent (the Majordomo first), as cache reads, cache writes, input and output, with how many times a session compacted. The numbers are what each engine reports with every turn, kept in the app's database for 90 days and never sent anywhere. Claude's count everything a turn used: subagents (like a reviewer), compaction and auto mode's classifier where it's billed. The first turn after a session resumes (after a restart or a stop, or after the Terminal tab) counts only the main agent's own calls, as Claude's totals then include the turns before. Antigravity reports each turn's tokens but not when it compacts, so its compactions show as none. Turns in the Terminal tab aren't counted.
   - The estate's Claude agents (and the Majordomo) use some Linear tools without asking: looking things up, and creating and updating issues. Only the Majordomo has Harvest, where it looks things up and logs finished time entries without asking; agents' chat sessions don't load it (their Terminal tab is your own Claude Code, with your connectors). Everything else asks you, even in auto mode (in chat, the classifier never decides Linear and Harvest actions, and the Majordomo can't answer them for you), including deleting, comments, money, timers, editing entries and merging, and any tool the connectors add later.
2. Click **+ Room** and pick a git repo (or a workspace folder, optionally with repos attached).
3. Click **+ Add agent** under the room, name it, pick its engine (Claude Code or Antigravity, once signed in), and optionally a model. Antigravity models are named like `gemini-4-hydrogen` or `Gemini 4 Hydrogen`; with none, it uses your Antigravity default. Antigravity agents show a label in the sidebar and chat header.
4. You can message any agent directly. Type a message and press **Enter** (**Shift+Enter** for a new line). Messages can use Markdown. A half-typed message stays in its chat when you switch to another, and across restarts. Agents run in **auto mode**: a classifier approves each tool call, blocks what looks risky (the tool card says **blocked by auto mode** and why, and the agent carries on another way), and asks you when it can't tell. Then click **Allow** or **Deny**; the prompt says why auto mode asked. Each prompt says in plain words what the agent wants to do (create, overwrite or edit a file, run a command, fetch a site), shows the change or the full command, and flags what deserves a second look: a file outside the agent's folder, replacing a whole file, and commands that delete files, push, rewrite git history, change things on GitHub, reach the network or publish. The flags are a quick check that can miss things: no flag doesn't mean safe, so read the command. A command's description comes from the agent, and is labelled as such. Click **Interrupt** (or press **Esc** twice) to stop a turn, and send a new message at any time to steer. An agent that ends its turn with work still running in the background (a command, or a subagent such as a reviewer) shows **Waiting on background work** and picks up again when that ends; **Interrupt** stops that work.
5. **Issues in flight per room, and its crew.** Each room takes at most so many Linear issues at once (2 unless you change it in **Settings**, for every room or one): an issue is in flight from when the Majordomo first hands out a plan or work on it there until it's done. A plan round counts once, however many agents plan it, and its work later on the same issue doesn't count again. A plan with no Linear issue counts too, until, after you've replied to it, a follow-up plan or the work that follows it names an issue (it then counts as that issue). Work without an issue, and more plans or work on an issue already in flight there, don't count. When a room is full, the Majordomo's new plans and work wait in the room's queue instead (and the issue isn't set to In Progress in Linear until it starts). Questions the Majordomo asks an agent about a room's code never count and never wait. Once the room and the engine both have space, the app tells the Majordomo (once per queued item, until the room's queue changes or the room fills up and frees again, and again after a restart), and it asks you in chat whether to start the next one; it starts it only if you say yes. With **Start queued work automatically** on in **Settings**, the app starts it itself instead, and the Majordomo tells you. A badge on the room's sign in the sidebar shows how full it is ("2/2 · 1 queued"; "3/2" after lowering a limit, which stops nothing), and hovering it lists the issues (marked "(plan)" while only planned) and plans with no issue. Mark an issue done with **Done** in the **Time** tab. For the rest, ask the Majordomo in chat: what's queued, to start queued work anyway in a full room, to move it up or down or drop it, or to stop counting an issue that was abandoned (it counts again if it's handed out again) or a plan with no issue you dropped. When it learns an issue's PR merged, it sets the issue to done and closes its time.
   - **The crew.** Each room keeps a Claude agent per issue it may have in flight (its limit), and one Antigravity agent; a room with no limit reuses a free agent too, and makes one whenever none is free. When the Majordomo plans, or hands out work for the room without naming an agent, the app picks a free agent of the crew: for work on an issue, one on its branch, then one that worked on it, then one not holding another issue in flight, then the one used least recently. An agent switching its worktree to another branch must have no uncommitted changes. A new agent is made only while the crew is short; when every one is busy, the Majordomo waits or asks you whether to add one. Queued work for no particular agent goes to whichever is free when it starts.
   - **Agents to spare.** **Needs you** offers, one card per room and without a notification, to archive the agents a room has beyond its crew: idle ones holding no issue in flight, clean worktrees first, then the least recently used, leaving out any whose reply or question you haven't seen. It comes up when an issue is done or stops counting, a task or its background work ends, a terminal closes, a limit changes, and on startup, but never because you added an agent. An agent leaves it when it gets new work. **Archive them** archives them (one with uncommitted changes still asks on its own); **Keep them** keeps them, and the card doesn't come back until another agent is spare.
6. Run several agents at once. Each engine has a cap (5 unless you change it in **Settings**): that many turns run together, and more wait as **Queued** and start when one finishes. The same cap limits how many tasks the Majordomo can have out on that engine.
7. In a repo room, each agent works in its own git worktree on its own branch (`estate/<name>`), shown in the chat header. Worktrees live in the app data folder, under `worktrees`.
8. Pick how an agent asks before using tools in the chat header: **Auto** (the default for new agents, which you can change in **Settings**: a classifier approves), **Ask before every tool**, **Accept file edits**, or **Plan only**. If Claude can't run in auto mode (say, it isn't available on your plan or model), the chat says which mode it runs in instead; a mode the engine refuses isn't saved.
9. The **Terminal** tab opens the real `claude` or `agy` on the same session, in the agent's folder. Chat pauses while it's open; **Close terminal** hands the session back to chat. Both start in the agent's permission mode (and `agy` in its model), not your own defaults. In the terminal, Claude's auto mode is its own: Linear and Harvest actions follow your Claude settings there, not the chat's ask-first rule.
10. **Archive** removes the agent's worktree and keeps its branch. If the worktree has uncommitted changes, it asks first.
11. Agents stay in the room they were created in: a Claude session belongs to its folder, so moving one couldn't keep its memory. To carry work into another room, add an agent there and tell it what it needs to know, or ask the Majordomo to (it sees only the tasks it handed out, not the agents' chats).
12. **Long sessions, and a new issue.** Claude sessions in chat (the Majordomo's too) compact their conversation into a summary once it reaches 200K tokens, instead of near the model's window (1M on Opus 5.5), so an agent may lose some earlier detail and read a file again. The Terminal tab follows your own Claude settings. When the Majordomo hands an agent work or a plan on another Linear issue than the one it last handed it, the agent starts a fresh session, with the end of its chat so far as a recap; more on the same issue, and work with no issue, carry on in the same session. Its chat in the app stays as it was.
13. **Needs you** in the sidebar lists everything waiting on you, with a Windows notification for each. During do-not-disturb hours (set in **Settings**) items wait without notifications, and one summary follows when the hours end; the top of the panel says whether they're on.
14. **Ctrl+K** opens a command palette: type part of a name to jump to an agent, Needs you, Time or Settings, to add a room or an agent to a room, or to start the Majordomo on a new session.
15. **Settings** (the ⚙ next to **+ Room**, or **Ctrl+,**) holds each engine's cap (1–20), the limit on issues in flight per room (1–20 for every room, and each room's own: blank for the default, 0 for none), whether queued work starts automatically, the permission mode new agents start in (the ones you add and the ones the Majordomo adds), the Majordomo's model (Default, Opus, Fable, Sonnet or Haiku, each the family's latest) and effort (Default or Low to Max; it applies from its next reply, without a new session), and do-not-disturb hours. Changes save as you make them: raising a cap starts queued turns straight away, and lowering it doesn't stop work under way.
16. Edits and new files in tool cards show as a diff with syntax colours.

App data (one SQLite file) lives in `%APPDATA%\Two Maggots Estate`. Set `ESTATE_USER_DATA` to use a different folder.

## Scripts

| Script                               | Does                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `npm start`                          | Runs the app with hot reload                                                                                                |
| `npm test`                           | Unit tests, including the adapter contract suite against fakes                                                              |
| `npm run test:live`                  | Contract suite against the real `claude` and `agy`. Uses a little of your plans (`ESTATE_LIVE_ENGINES=antigravity` for one) |
| `npm run check:native`               | Loads better-sqlite3 and node-pty inside Electron                                                                           |
| `npm run make`                       | Builds the Windows installer (see Installing it)                                                                            |
| `npm run typecheck` / `npm run lint` | TypeScript and ESLint + Prettier                                                                                            |

## Where it's at

[CHANGELOG.md](CHANGELOG.md) lists what each version added; the newest is at the top.

- **Built:**
  - Phase 1: rooms, Claude agents, chat with streaming text, tool-call cards, permission buttons, interrupt and steering, login status.
  - Phase 3: many agents at once with a concurrency cap and queue, a git worktree per agent in repo rooms, the Terminal tab, per-agent permission mode. Agents and chats survive a restart; quitting interrupts and closes every session.
  - Phase 4: the Needs-you list, Windows notifications, taskbar badge, do-not-disturb hours, and the Majordomo's `ask_papa`.
  - Phase 5: the Majordomo, which plans with a Claude and an Antigravity agent, hands the work to Claude, keeps time per Linear issue and logs it to Harvest.
  - Antigravity agents (over `agy acp`, the Agent Client Protocol), side by side with Claude ones.
- **Not planned for now:**
  - The rest of Phase 6 (Codex).
  - Phase 2, the pixel office.
  - Phase 4's optional Claude Code hooks, to show sessions started outside the app: they'd write to your global `~/.claude/settings.json`.

## Development

The code is at [github.com/kndshein/two-maggots-estate](https://github.com/kndshein/two-maggots-estate). CI (GitHub Actions) runs on Windows and Ubuntu: it installs, checks the native modules load in Electron, then runs the typecheck, lint and tests, and packages the app. It runs on every pull request (when it's opened and on each push to it) and when a change lands on `main`. Changes that only touch Markdown or `docs/` don't run it.

## Known issues

- `npm audit` reports moderate warnings in build tools only, none of which ship in the app: old `glob` copies in the installer makers (Squirrel, deb, rpm), with no fixed version upstream. Forcing a newer `tar` into `node-gyp` to clear its warning breaks rebuilding native modules (`tar` 8 dropped the streaming extract `node-gyp` uses), so `node-gyp` keeps `tar` 7 until it updates.
- No Electron end-to-end (Playwright) test yet.
- The first time Claude opens a new worktree in the terminal, it asks whether you trust the folder. Answer once per agent.
- Opening the terminal for an agent that has never chatted starts a fresh Claude session; chat can't pick that one up afterwards.
- When an agent finishes a task, the majordomo is told straight away and takes a turn, which uses a little of your plan. A task stays open while its agent waits on work it runs in the background, and is reported when the agent's next turn ends with none left. If that work ends and the agent doesn't pick up within 5 seconds, the app tells it once. After 30 minutes of waiting the task is reported anyway, with what's still running, and what the agent says later follows. A self-started turn holds one of its engine's slots like any other, so it can briefly go one over the cap.
- A message sent while an agent works can, if it arrives just as the turn ends, run as a turn of its own while a queued agent starts: briefly one more turn than the concurrency cap.
- Removing a room leaves any worktree with uncommitted changes on disk (clean ones are removed).
- Antigravity agents run in `agy`'s own auto mode too. If `agy` doesn't offer it, the agent won't start and says why. If `agy` ever switches a session to another mode than the one set, the app stops it. The app refuses to run Antigravity agents if your `agy` settings have `"toolPermission": "always-proceed"`, or a value it doesn't know asks first. With `"proceed-in-sandbox"`, commands that run in `agy`'s sandbox go ahead without asking.
- The first time `agy` opens a folder in the terminal, it asks whether you trust it. Answering yes adds the folder to `trustedWorkspaces` in your own `agy` settings.
- The majordomo itself is always Claude: its tools are served in-process, which only the Claude engine can use.
- With Antigravity, a message sent mid-turn joins the turn under way rather than starting its own.
- An Antigravity agent set to **Ask before every tool** asks before every shell command, even read-only ones like `git status`, unless your `agy` settings have `"toolPermission": "proceed-in-sandbox"` and its sandbox is available (on Windows: Windows 11 24H2 with the August 2026 update or later; `agy` ignores the setting without saying so where it isn't). With the sandbox, commands run without asking but can't write files: tried on Windows 11 26H2, even writes inside the project folder were refused. A command that needs more asks to run outside the sandbox. In auto mode (the default), `agy` approves edits and the commands it judges safe itself, and asks before irreversible ones.
- Planners aren't put in the engines' own Plan modes: Claude's ends by asking to start the work, which would skip your choice. They're told to plan only. In auto mode, though, the classifier (not you) decides anything a planner tries to change, so it isn't guaranteed to be refused; the Majordomo can't approve a planner's prompts. An agent set to **Ask before every tool** asks you instead.
