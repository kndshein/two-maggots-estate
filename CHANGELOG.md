# Changelog

## 0.30.0 — The app no longer lags when messages arrive

- **No lag when messages arrive.** Each new message used to make the app rebuild every thread's summary from scratch, several times over, so the chat stuttered and typing stalled as messages came in. Now changes made together cause one rebuild, and only the threads that changed are redone. With 5,000 messages across 200 threads, the work per arriving message went from about 380 ms to about 4 ms.
- **Open threads reload less.** An open thread reloads its history only when something in it changed, not on every change in any thread.

## 0.29.0 — Waiting questions are compact at the bottom of the Majordomo's chat, and it updates Harvest entries with a heads-up

- **Waiting questions at the bottom of the chat** are small boxes of two lines.
  - The first line has the question, cut short with "…" when it's long (the whole question shows on hover), then its thread's title, which opens the thread, and **↑**, which jumps to the message that asked it.
  - The second line has the options and **Answer in chat** in one row. They wrap onto another row when there are too many, and none are hidden. An option's description shows on hover.
- **Questions fold under the message that asked them**, and they can be answered in their thread too.
- **Answer in chat** pins the question to the chat's box, so what you type next answers it. One Esc lets go of the pin; double-Esc still interrupts the Majordomo, but only when nothing is pinned. Once a pinned question is answered, wherever that happens, the box goes back to messaging the Majordomo.
- **Harvest.** The Majordomo, and any subagent it starts, can change a time entry without asking. Each change posts a heads-up note in its chat with the entry, its hours before and after, and its date if it moved. If it hadn't read the entry first, the note says its hours before aren't known. Deleting an entry still asks first.
- **Architecture doc.** `docs/ARCHITECTURE.md` is now a map of the whole app in diagrams, with references into the code.

## 0.28.0 — Talking to the Majordomo happens in threads, and each question is asked once

- **Threads.** Each issue has one thread, work with no issue gets a titled thread of its own, and each room has a crew thread for its agent offers. The Majordomo places your messages and its own in them, and agents' reports fold under the message they answer.
  - A thread opens from its tab on the Majordomo's message in its chat, from **Needs you**, from a room's page, or from a notification. It shows its history, oldest first, with its open asks, and a box to write in it. **Move to…** moves a message to another thread.
  - Messages and asks from before are carried over into threads as the app updates.
- **Each question is asked once.** An ask is in one thread. It shows with the same answer controls there, in **Needs you**, on the room's page and in the asking agent's chat, and answering it in any of them closes it everywhere. An agent's asks and tool prompts wait on the Majordomo, which puts them to you.
- **Needs you** has one row per thread waiting on you, oldest first, with **Open thread** and **Time UAT**, and the Majordomo's errors.
- **Rooms.** A room card with a thread waiting on you turns yellow, with a **Waiting on you** strip: its arrow opens the thread at the ask, and its crown opens the Majordomo's chat at it. A room's page shows the latest in its threads, what waits on you, and its other threads.
- **Time.**
  - A Done the Majordomo marks is held until your next input, so the time since your last input goes where that input says. Under **Logged** it reads **Not yet: at your next input** until then. Your own Done logs at once, and an issue's entries log in order.
  - A time away asks what you were doing: an issue, **At my desk** or **Testing**, with **Undo** on what you counted. Time while the app was closed counts for nobody.
  - Hours round half to even, so time shared evenly doesn't bill every line over.
- **Linear.** The Majordomo may comment on issues and attach files to them without asking. Each one gives you a heads-up note in its chat, and in the issue's thread, with **Open in Linear**. Agents' Linear writes go through the Majordomo.
- **No real data in the repo.** `npm test` and a CI check refuse real issue ids in added lines, comments and Markdown included, and the git hooks also check a deny-list kept outside the repo.

## 0.27.0 — Agents run their servers through the app, test runs aren't stopped mid-command, and the window stays light

- **Every server goes through the app.** Agents now run anything that keeps running (dev servers, watchers, webhook listeners, static servers, Electron dev builds) through the app's dev server hosting, never in their shell. So none outlives a task or holds one open, and the app can see and stop all of them.
  - Besides the room's dev script, an agent can run named processes, each with its own command and worktree, ready when it answers on its port, when a line of its output matches, or at once. One that builds first can wait up to 30 minutes to be ready. Only the dev script takes the room's port; the others get the next free one.
  - The room card in the sidebar shows a row per process: the dev script by its port, the others by name. Logs, Open, Stop and Switch, the Majordomo's list and stop, restarts around a branch switch, giving up a worktree and cleanup after a crash all handle each one. A process with nothing to open, like a watcher, is no longer dimmed as if it had stopped.
  - A value can come from a .env file or a command's output. It's kept only in memory, and output shows `[NAME]` in its place. A start is refused if its command, or any script in the package.json beside it, names such a value, since the shell would put it on a command line where any process list shows it.
  - A Claude worker's shell refuses these commands and names the call to make instead. The Majordomo's refuses them too, and tells it to ask a worker. Quoted text, like a PR body that mentions `npm run dev`, no longer trips it.
  - When a worker's turn ends with only servers left running, its task ends then, not at the next periodic check.
- **Test runs aren't stopped mid-command.** On Windows, a program run through Git Bash looked left behind while the agent's command still waited on it, so a run like `npx playwright test` was stopped when another agent's task ended. The app now reads Git Bash's own process list for the real parent, so it's left running, and a server started through Git Bash is found under its agent.
- **The window stays light.** With agents working and a long chat open, the window used most of a CPU core and climbed past 2 GB. It now stays around 2% and under 100 MB.
  - Working pills, room tiles and the Majordomo's button are solid green, with no animated ring.
  - While an agent writes, three dots light in turn below the chat, then the reply appears whole, not word by word. All tool lines are dimmed, not just finished ones.
  - A chat draws its newest 100 to 150 messages, with **Show earlier messages** for the rest. Scrolled up, what you're reading stays put as new messages arrive, with **Jump to latest** to go back.
  - The status bar's **Recheck** arrow spins again while it checks.

## 0.26.0 — Every question the Majordomo asks goes to Needs you

- **Every question goes to Needs you.** The Majordomo sometimes asked a question only in its chat reply, so it never reached **Needs you**. Now it asks each one on a decision card: with the room it's about, or with no room for a question like which issue or which Harvest project. Questions that wait for an answer mid-work are asked as before.
- **The app checks.** When the Majordomo's turn ends with a question that isn't on a card it opened that turn, the app sends it back once to ask it on one. You first see the question in its reply, then a moment later as a **Waiting on you** message, with a card in **Needs you**.
  - A question counts when a sentence of the Majordomo's own ends in "?". One in code, a link, a quote or a blockquote doesn't.
  - A question in its message about plans that came back ("Go ahead with it?") is already on the plan card, so it isn't asked again.
  - It doesn't send the Majordomo back while its session is stopping or the app is closing.

## 0.25.0 — Copied data opens on hold, the app stops only its own processes, Antigravity agents only read, and every issue in flight is there to put time on

- **A copy of the data opens on hold.** The data now names the folder it belongs to. Opened from another folder, you can look at everything, but nothing runs and nothing changes, and a bar above the status bar says so. In the installed app, **Use this copy as my real data** on the bar takes the copy on, after a confirmation, and restarts.
  - Updating never puts the installed app's usual folder on hold, and a backup put back in the same folder opens as usual.
  - A folder is told apart by its path only, so a copy at the same path on another PC opens as usual. If you've run the installed app with `ESTATE_USER_DATA`, that folder opens on hold once after updating.
- **Dev builds stay off real data.** They use their own folder, `%APPDATA%\Two Maggots Estate Dev`, and refuse the installed app's, also through `ESTATE_USER_DATA`. `ESTATE_SAMPLE=1` opens made-up sample data, always on hold.
- **The app stops only its own processes.** Windows gives an ended program's process ID to new programs, so stopping a leftover process could reach a stranger. Now the app stops one only when the program, command line and start time all match what it saw.
  - After a crash, it stops a dev server left running only if its program and command line still match. Servers left from before this update can't be checked, so they're forgotten, not stopped.
  - If a program the app didn't start holds a dev server's port, it's left running, and the message names a free port to give the room.
  - Quitting no longer waits for a check per open terminal.
- **Antigravity agents only read.** Windows enforces it: they run at low integrity, so writes outside their own scratch folders are refused. The app answers their prompts itself: reads and commands go ahead, `gh` and `git push` are refused, and nothing waits on you. It fetches the repo before each turn, since the agent can't.
  - They use their own settings in the app's data folder, not `~/.gemini`. So an existing Antigravity agent starts a fresh conversation once, with the end of its chat as a recap.
  - Their chat header says **Read-only**, with no Terminal tab or permission menu. They run on Windows only.
  - The README says what this doesn't stop, like the network or a script that gets past the `gh` refusal.
- **One card per question.** The Majordomo can't open a second **Needs you** card for a question that may already be open in the same room. It asks again on the open card, or says the new question is a separate one. **Dismiss** on a decision card says it closes the card without sending an answer.
- **Every issue in flight to put time on.** Wherever you pick an issue for your time (the time-away bar, the **Time** page's time away and unplaced messages, and Ctrl+K's **Time UAT on…**), the list has every issue in flight in any room, with time open or recently logged, grouped by client code. It ends with **Look up in Linear…** for any other open issue.
  - Logged issues say when ("logged today"), since time on them is rework. Issues that agents' time already covers are greyed out at the end of their group, and can't be picked.
  - The time-away bar now shows even when agents' time covers every issue it knows, and offers the Linear lookup.
  - Ctrl+K asks Linear only for an issue ID or words no command matches.
  - Each time-away check reads the database the same number of times however many issues it offers, so it stays quick with many.

## 0.24.0 — Each answer counts only for what it's about, decisions show the whole exchange, and you can reply to finished work and errors from Needs you

- **Each answer counts only for what it's about.** The Majordomo now records which decisions and rooms each of your messages is about. One message can answer several decisions: each one it settles closes, and what you didn't mention stays open.
  - In the Majordomo's chat, a message that asks you something dims once you've answered everything it asks. Its other messages dim once you write about their room.
  - When it isn't clear what you mean ("Yes, do it" with three decisions open), nothing dims or closes, and the Majordomo asks you which one.
  - Each agent gets only the part about its own issue. The app refuses to send an agent work from your message on an issue that still waits on your decision, unless the Majordomo has said the message is about that issue. It also stops an agent being sent your words about another issue, but only when they're repeated word for word.
- **Decisions stay open until they're settled.** Handing out more work on an issue no longer closes its decision, though giving the work after you've replied to a plan does. A second question about the same issue gets a card of its own instead of replacing the first, and a question asked again keeps its card.
- **The whole exchange on the card.** A decision in **Needs you** and on its room's page shows what you and the Majordomo said about it, oldest first. With more than three messages, **Hide earlier messages** leaves only the newest. A long message folds, with **Show full message**.
- **Answered decisions leave Needs you.** An answer on the card clears it, and takes it off the count, at once. It used to stay, greyed, until the Majordomo closed it. After an answer in the Majordomo's chat, the card leaves once the Majordomo has read it and said which decision it's about.
  - It comes back when the Majordomo follows up, when your answer wasn't sent or you took it back, or when work stops with the decision still open. The card says so when nobody is working on it. This holds after a restart too.
- **Reply to finished work and errors.** Those cards have a reply box now. What you write goes to that agent, and the card leaves, as it does when you write in the agent's chat or click **Dismiss**. The Majordomo's own cards also leave once you've replied to what it said, or it has answered you after an error. Only looking at an agent's chat no longer clears its card. A finished card holds the agent's whole reply, not only its start.
- **Agents' questions reach you.** An agent that needs something from you ends its reply with a line `Needs an answer: …`. On work the Majordomo handed out (other than a plan, which has its own decision), that becomes a decision. If you were the one talking to the agent, its card says **Needs an answer**, even if you were looking at its chat.
- **Questions wait for you.** A question an agent asked stays until you answer or skip it, even after its turn ends or the app restarts. A late answer goes to the agent as a message. Writing in the agent's chat while it waits on a question counts as your answer.
- **The Majordomo keeps up when you talk to an agent.** While an issue or plan it handed that agent is in flight, it gets your words and the agent's reply, so it can close a decision you settled there.
- **Less gets lost.** If a message of yours never went (the app closed while it was queued, say), the chat says so, and the decision, finished work or error you answered comes back with your text in its box. What agents reported is kept until the Majordomo has read it, and sent again after a restart, a crash or a failed send.
- **Messages from before this update** dim as they did: what they were about wasn't recorded, so anything you wrote after them, up to the update, counts as a reply.

## 0.23.0 — Your time counts on the issue you respond to, and an agent's time stops while it waits on a server

- **Each minute of yours counts in one place.** In the chat of an agent on an open issue, it's that issue's. Anywhere else (the Majordomo's chat, a room's page, **Needs you**), it waits until you respond to something, and counts on the issue that's about, wherever you read up on it. It no longer counts on every issue that's waiting on you.
  - The Majordomo says what each of your messages was about, with its new `about_issue` tool. A message about several issues shares its time between them evenly.
  - If you stop using the app before you respond, what you read last goes to the issue you last responded to in that same place: that chat, that room's page or **Needs you**. If there's none, or it's done, the time goes to Business Operations.
- **Business Operations.** Your time on no issue has a section of its own on the **Time** page, per client. It's your time on the **Time** page and in **Settings**, and your messages about no issue: one about a client counts as that client's, even if it has no room, and one about neither as your own. Once a day, when you start the next one, the Majordomo gets it to log to Harvest, and the **Logged** table shows it.
- **Unplaced messages.** When nothing tells what a message was about, its time isn't counted on a guess. The **Time** page lists the message, and you pick an issue or a client. The Majordomo is asked about it once too.
- **More servers are left out of issue time.** The app now looks for a server every few minutes for as long as a Claude agent's command runs, including a command that holds its reply open and one a subagent of its runs.
  - Only the time from when the server started listening comes off, even if it was already counted, but not once it's been logged. A build or install before it still counts.
  - Servers that Antigravity agents run still count as work.
- **Queued messages after a failed start.** When the Majordomo's session failed to start, the next two queued messages could go out at once. They go one at a time again.
- **Time from before this update** stays as it was counted.

## 0.22.0 — Urgent work starts at once, issue time leaves out dev servers, and a UAT timer and time away you can count

- **Urgent issues skip the room limit.** A plan or work on an issue that's Urgent in Linear starts at once, even when its room is full, and the Majordomo tells you it went over the limit. It never goes over an engine's cap on tasks out: the reply says it's waiting on that. When Linear can't say (signed out, failing or slow), the app uses the last priority it saw, or treats the issue as not urgent.
- **A helper for urgent work.** If the room's crew is all busy, the app makes one more agent for that urgent issue alone. Its chat header shows **Helper for** and the issue. It's archived once the issue is done or released and it's free. If it can't be archived (uncommitted changes, say), the Majordomo asks you what to do with it. No helper is made while a crew agent is blocked by failed tasks. **Settings → Rooms → Bring in a helper agent for urgent work** turns helpers off; it's on by default.
- **Approve a merge or release ahead.** When your answer to a decision approves merging or releasing its issue ("merge it once CI is green"), the Majordomo records it and goes ahead when the time comes, without asking again. The approval lasts while the issue is in flight. `list_rooms` and the briefing show it.
- **Any free Claude agent can do planned work.** Once you've replied to an issue's latest plan, the work can go to another Claude agent in the room when the planner is busy. The Majordomo sends it the chosen plan in full.
- **Dev servers no longer count toward issue time.** A command a Claude agent runs in the background that listens on a port counts as a server, not as work the agent waits on. The agent goes idle, its issue's time stops growing, its task can finish, and it can be archived. The app checks for servers as the command starts, then 15 seconds, 1 minute and 5 minutes later. Test runs never count as servers, and other background work (a build, a CI watch) still counts. Time counted before this update doesn't change.
- **A UAT timer.** **Time UAT** on a Needs you card times your testing on that card's issue. If the card has no issue, Ctrl+K opens to pick one, and you can start or stop the timer from Ctrl+K at any time. The status bar shows the timer with **Stop**, and the Time page shows its share of the issue's time.
  - One timer runs at a time. It has no idle cutoff, and stops by itself after 5 hours, when the computer sleeps, when the app closes, or when the issue is done. After a crash, it counts up to the last minute saved.
  - Time that overlaps an agent's work on the issue counts once. Starting the timer on a done issue opens it again, as rework.
- **Count your time away.** When you come back to the app after more than 10 minutes, a bar above the status bar says how long you were away and asks whether to count it on an issue: the one you were on, or any other open one. The Time page lists every time away you haven't answered.
  - Count all of it, or a part from 5 minutes to 4 hours, starting from when you left. At most 5 hours of one time away can count. Over an hour, the button that counts all of it is a plain one, so a stray click is less likely to count hours.
  - It adds exactly what you choose. Time the issue already counted, and time you already counted on another issue or with the UAT timer, isn't offered again.
  - **Undo** takes it off until you click **Done** or the time is logged. **Wasn't work** closes the question without counting anything.
  - Time away from before this update isn't asked about.

## 0.21.0 — Paused work carries on by itself when the usage limit resets

- **Paused tasks carry on by themselves.** A task paused at the usage limit carries on when the limit resets: the same agent, on the same branch, from where it stopped. The time is the latest reset among the limits the status bar shows as used up, or the one in the engine's message ("Resets in …"). With neither, it tries again every 30 minutes. If a limit still shows as used up at that time, the task waits for its reset. A task paused before a quit carries on after the next start, once the engines' sign-ins are checked. Tasks paused in 0.20.0 carry on at the next start.
- **When it waits.** A task waits while its agent is busy, open in the terminal or being handed work, while its engine isn't signed in, or while the engine's cap on tasks out is full. The task paused longest goes first, and a paused task's issue keeps counting toward its room's limit.
- **Pause and carry on when you ask.** The Majordomo's new `pause_task` and `resume_task` tools pause a running task until the limit resets, or carry a paused one on now. An agent's ⋯ menu shows when its paused task carries on, with a **Carry on now** item.
- **The agent is kept for its task.** An agent with a paused task gets no other work until the task carries on or is cancelled. Cancelling a paused task frees the agent. Archiving the agent ends the task, and the Majordomo is told.
- **The Majordomo hears once.** The pause report says when the task carries on. When paused work carries on, the Majordomo gets one message for the batch, and the agent gets its task again. `list_agents` and the briefing show paused tasks.

## 0.20.0 — Cancels and usage limits no longer block agents, and you can let go of a blocked agent's failed tasks

- **Usage limits aren't failures.** When an engine stops a turn at its usage limit (Claude's rate limit, or Antigravity's quota), the chat shows the engine's message (or "Stopped at the usage limit.") and the task ends as **paused**, not failed. The task's issue stays in flight.
- **A fairer block.** The Majordomo stops giving an agent tasks only when its last 3 tasks all failed, with no successful turn of its own in between or since. Cancelled, paused and finished tasks break the run, so an agent with one failure and two cancels isn't blocked any more. `list_agents` shows which agents are blocked.
- **Let go of failed tasks.** A blocked agent's ⋯ menu says why it's blocked and offers **Let go of failed tasks**. The agent can then take tasks again, and the Majordomo is told. The Majordomo can do the same with its new `release_tasks` tool, only when you ask. A successful turn of the agent's own (you writing to it, say) also clears the block. The tasks' results don't change.
- **Add to a running task.** The Majordomo's new `add_to_task` tool adds a correction, or something you said since, to an agent's running task without stopping it.
- **Tidier menu notes.** A note at the top of an agent's ⋯ menu no longer shows a doubled line above it.

## 0.19.0 — A compact layout in a frameless window, the room's repos for workspace agents, and clickable localhost links

- **A compact layout with consistent spacing.** Every header (chat, room, Time, Settings) is the same height, with the same padding. Sections and rows share one spacing throughout.
  - **A frameless window.** Minimise, maximise and close sit at the top right. The window's background follows light or dark, so it doesn't flash the other colour at its edges.
  - **The sidebar.** The majordomo, Needs you and Time sit at the top, and each room has a card. A card shows its workers as pills, what they're running, and buttons to open the room's folder in File Explorer or in your code editor. Collapsed (Ctrl+B), the sidebar becomes a strip: the crown, the Needs you count, Time, and a tile per room with its acronym.
  - **Room pages and chats.** The room's top bar shows its agents as pills, and the majordomo's pill isn't coloured. An agent's chat header puts the issue link and the issue name on a row under the agent. A message's time sits flush with the bottom of its chat box. When a chat box turns yellow, its file tab does too.
  - **Needs you.** Items are grouped in a box per room, which names the room once. "Waiting on you" rows line up with the room page's other rows, with no dot.
  - **Settings.** Pick your code editor from the ones the app knows, with the ones found on this computer listed, or type any command. The Node version and the command are checked as you save.
- **Workspace agents get the room's repos.** An agent in a workspace room gets its own git worktree of each repo attached to the room, on its own `estate/<name>` branch. Claude, Antigravity and the terminal all get these worktrees. A repo detached since then has its clean worktree removed. A worktree with changes is kept, with a note to the agent. Archiving or removing a room cleans these worktrees up. The same repo can't be attached twice.
- **Issue branches when the remote can't be reached.** The app now uses the copy of the issue's branch that the repo already has, instead of starting a new, untracked branch from main. The agent is told where the branch came from, and asked to merge in the remote's work before pushing.
- **No two rooms with one name.** Adding or renaming a room to a name another room already has is refused, whatever the case, spacing or Unicode form. The majordomo can then always find a room by its name.
- **Links in chat open in the browser.** `http://` and `https://` links open in your default browser, `localhost` and IPv6 included. Other schemes, such as `mailto:` and `file:`, stay plain text.
- **More reliable tests.** Database tests run in memory unless they test the file itself, and the fake engines' long-prompt tests run until they're interrupted.

## 0.18.0 — A message per room from the Majordomo, decisions answered from Needs you, and "Waiting" only while a decision is open

- **A room waits on you only while a decision is open.** A room shows **Waiting** only while a decision about it is open in **Needs you**. The app no longer guesses from the chat, so a room stops waiting as soon as its decision closes, and writing about something else doesn't clear it. A decision opens when:
  - the Majordomo compares plans for an issue;
  - it leaves something to you in a message about a room;
  - it asks you a question with `ask_papa`, which can now be about one or more rooms;
  - the app asks whether to start queued work now that a slot is free. That message now names its room.

  A decision closes when:
  - the Majordomo quotes your answer with its new `decided` tool, word for word, from what you wrote after the question;
  - what it was about moves on: the work is handed out or finished, the queued work is started or dropped, the room fills up, or the room is removed;
  - you click **Dismiss**.

  Open **Plans are ready** items become decisions about no room on update. Decisions open even when the Majordomo's turn is interrupted or fails, and a newer question about the same thing replaces the older one without a second notification. A fresh Majordomo session is told which decisions are open.

- **One message per room.** The Majordomo writes each room's news (a report, plans compared, a question) as its own chat message, labelled with the room and shown on the room's page as its latest message. On update, older replies about exactly one room get that room's label once. After that, a room's latest message comes only from labelled messages. The room page no longer shows the same message twice when it's also the waiting decision's.
- **Answer decisions from Needs you.** Each decision shows the Majordomo's message, folded when it's long, with a box to answer in that keeps half-typed answers until the decision closes. Your answer goes to the Majordomo's chat as your own message, with "Answering: <question> · <room>" above it, and waits in the queue if the Majordomo is busy. Taking it back from the queue puts it back in the box. The card shows when you answered and stays until the Majordomo closes the decision.
  - An answer on a card goes with that decision only.
  - One chat message, or one `ask_papa` answer, can settle several decisions across rooms, part of one, or none. The Majordomo closes each one it settled and leaves the rest open.
  - If the app closes before a queued answer goes, or it can't be sent, it shows as **Not sent** in the chat, and the card puts your words back in its box.
- **Jump to what's waiting.** In the sidebar, a room with open decisions shows a **Waiting** button (**Waiting 2** for two). It jumps to the message that asks you, then to the next one on each click. The Majordomo's own entry shows one for decisions about no room. Decisions the app raises jump to the message that raised them, like the report of plans or the "A slot is free" notice.
- **Time.** An answer from Needs you counts toward the decision's issue, as a chat message does, from when you wrote it. An answer that settles decisions on two issues counts toward both.

## 0.17.0 — The Majordomo reads every agent's chat, agent names are never reused, and worktrees that don't collide

- **The Majordomo reads every agent's chat.** Its new `read_chat` tool reads any agent's chat as it's stored, including what you wrote to the agent yourself, without writing to the chat or interrupting the agent. It reads archived agents too, and its own chat from earlier sessions, so a fresh Majordomo session looks there instead of asking you.
  - It gives the latest messages first and can page further back. Tool calls fold into one line unless it asks for them one by one. The latest message is cut at 6,000 characters, older ones at 2,000, and each read stops at 16,000; reading one message by itself gives it whole, up to 40,000.
  - It can search one chat or every chat, newest first. It matches what was written, not text that only appears in a tool's hidden input or the app's own labels.
  - A turn that only reads a room's chats doesn't count as about that room on its page, so it doesn't change the room's latest message or clear its **Waiting on you**.
  - `list_agents` shows when you last wrote to each agent, and the Majordomo is told which agents you wrote to directly since its last reply.
- **Agents are told apart by id, and names are never reused.** A new agent can't take a name any agent has had, archived ones included, nor one held by queued work; only names from a removed room come free again. **New agent** says so if you type a used name (in any case), and keeps the form open. The Majordomo's tool cards now store the ids of the agents and rooms each call was about, and older turns are filled in once on update, so an old name always points at the right agent. The Majordomo still calls agents by name when talking to you.
- **Where new names come from.** Every agent the app names itself takes the next unused name from its built-in list of plant names, then from 100 standby names that Claude Haiku makes up ahead of time in the same style. Standby names are kept across restarts and topped up in the background, only on a Claude subscription login, never API billing. Making an agent waits on Haiku only when no standby name is left; if that fails too (offline, say), it fails with a plain error saying to try again in a few minutes, while the app keeps retrying (after 1 minute, doubling up to 30, and at once when Claude signs in). The Majordomo no longer makes up names, though it can still pass one you asked for.
- **A plan always goes to two planners.** Before asking either, a plan gets both: a free agent of the room's crew, or a name for a new one. If either can't be had, the whole plan fails with that same retryable error: neither planner is asked and nothing counts toward the room's limit. An engine that isn't ready still lets the plan go to the other, saying so, as before.
- **Worktrees don't collide.** All of a repo's worktrees share its git folder, where git fails rather than waits on a lock. Now:
  - The app adds, switches and removes a room's worktrees one at a time, so agents made or switched at once no longer fail on each other, and two hand-outs at once no longer give new agents the same name.
  - Checking an agent's worktree for changes no longer touches its index, so an agent's commit at that moment no longer fails with "index.lock exists".
  - If two agents are switched to the same issue's branch at once, the second says the first already works on it.
  - Switching to an issue's branch that's on GitHub takes one fetch instead of two, and the branch always tracks its remote branch, even when git's config was busy.
  - The remote's default branch is found more reliably: an `origin/HEAD` pointing at a deleted branch is skipped, and a branch like `main/sub` is no longer taken for `main`.

## 0.16.0 — A page for each room, the Majordomo's latest message about it, and agents' questions as questions

- **A page for each room.** Click a room's name in the sidebar (or pick it in **Ctrl+K**) to open its page. It shows what's **Waiting on you** in the room, then its issues:
  - **In flight** (so many of its limit): each issue with its agent, whether it's planning or working, its project, status, priority and due date, and its pull requests (from Linear and from GitHub on the agent's branch). **Done** finishes the issue's time as the Majordomo's `issue_done` does, and the Majordomo logs it in Harvest. **Stop counting** frees its place in the room.
  - **Queued**: work waiting for space, with **Start** (or **Start anyway** when the room is full), **↑**/**↓** to reorder and **Drop**.
  - **Up next**: the room's open Linear issues not already in flight or queued, in the order they'd be worked on: issues already started in Linear first, then Todo, Backlog and Triage, each by priority, then due date. **Start** asks the Majordomo to plan the issue in the room.
- **The app reads Linear itself.** **Sign in with Linear** on a room's page opens Linear in your browser once; the app then reads issues read-only through Linear's own MCP server, with no API key and no tokens spent. The sign-in is kept encrypted on this computer. Each room picks its Linear initiative or project on its page. Issues aren't stored: they're read when you open the page (at most once a minute, or on **Refresh**). Signed out, a room's page shows In flight and Queued only.
- **The Majordomo's latest message about each room.** A room's page shows, under **From the majordomo**, the latest thing the Majordomo said about the room, with **Show in the majordomo's chat** to jump to it there. In the Majordomo's chat, that message carries the room's name; click it to open the room's page. When the room waits on you (an issue of its, or plans for it, came in since you last replied about the room, or the Majordomo's question about it is still open), the page says **Waiting on you**, the label turns honey, and the room gets a honey dot in the sidebar (a room shows this only once the Majordomo has a message about it). A message counts as about a room when its turn had a report from one of the room's agents, or the Majordomo's tools named the room, one of its agents, a task handed out there or an issue handed out there; one that only mentions the room in its text doesn't. Your reply counts as about a room when the Majordomo's turn after it is about the room or, when that turn isn't about any room, when the Majordomo's last message before it was (so "ok thanks" clears it too). It's worked out from the chat as it is, so nothing is stored and no tokens are spent.
- **Agents' questions show as questions.** When an agent asks you something (Claude Code's AskUserQuestion), its chat and **Needs you** show each question with its options and what they mean, instead of an Allow or Deny prompt for the tool. Choose an option, several where the question allows it, or type your own answer, then **Answer** (or **Send answers** for several questions); **Skip** leaves it unanswered. A single question with one choice answers as soon as you click an option. **Needs you** labels it **Has a question**, and its notification says what the agent asks. The Majordomo's own questions (`ask_papa`) use the same form.
- **The Majordomo hears agents' questions and can pass on your answer.** When an agent on a task the Majordomo handed out asks you something, the Majordomo is told the questions as they're asked, and `list_agents` and `check` list them. If you already gave the answer in its chat, it passes it on with the new `pass_on_answer`, quoting your words: the quote has to be in a message you sent it since the agent's task began, word for word (case and spacing aside), and an answer that isn't one of the options has to be your words too. Otherwise it tells you the agent is waiting. The agent's chat notes the answer it passed on, with your quote. It never answers a question on its own judgment, and `answer_permission` still can't answer one.

## 0.15.0 — Dev servers in the sidebar, a crew per room, Update now, and time while agents wait

- **Update now.** **Settings** has a new **Updates** section, at the top: the version you're running, and **Update now**, which checks GitHub for a newer release right away. It downloads with a progress bar (so many of so many MB), then offers **Restart to update**; it never restarts by itself. With nothing newer it says you're on the newest version, and when it can't check (offline, say) or the download fails, it says why, with **Try again**. **Update now** is in **Ctrl+K** too (while no check or download is under way), and so is **Restart to update** once an update is ready.
- **Updates come straight from GitHub.** The app reads the newest release's file list from GitHub itself, when it starts, every 10 minutes and on **Update now**, instead of asking Electron's update service, which caches releases and could find a new one an hour or more late. Squirrel still downloads, checks and applies the update as before. A check while a download is under way is skipped, so the update isn't downloaded twice.
- **Restarting to update asks first while agents work.** Wherever you restart from (Settings, the status bar or Ctrl+K), if any agent is mid-task the app says how many and that restarting stops them, and restarts only if you say so. With none working it restarts straight away, as before.
- **Plans count toward a room's limit on issues in flight.** An issue now counts from its first plan in the room, not its first work. Both planners of one plan round count as one issue, and the work that follows on it doesn't count again. A plan with no Linear issue counts too, until, after you've replied to it, a follow-up plan or the work that follows it names an issue; ask the Majordomo to stop counting one you dropped. When a room is full, `plan` queues like work does, and starting it from the queue asks the planners then. The room's badge counts these, and its hover marks planned-only issues "(plan)" and lists plans with no issue. Nothing starts to count with this update: plans already handed out on an issue with no work yet don't count until they're handed out again.
- **Each room keeps a crew of agents.** A room keeps a Claude agent per issue it may have in flight (its limit), and one Antigravity agent. When the Majordomo plans, or hands out work for a room without naming an agent, the app picks a free agent of the room's crew: for work on an issue, one already on its branch, then one that worked on it, then one not holding another issue in flight, then the one used least recently. It makes a new agent only while the crew is short. When every one is busy it refuses, and the Majordomo waits or asks you whether to add one. Before, plan reused any idle agent and work without one named always made a new agent, so rooms filled up with agents.
- **Needs you offers to archive only the agents a room can spare.** One card per room, **Agents to spare**, offers to archive the agents it has beyond its crew, without a notification: idle ones holding no issue in flight, clean worktrees first, then the least recently used, leaving out any agent whose reply or question you haven't seen yet. It comes up when an issue is done or stops counting, a task or its background work ends, a terminal closes, a limit changes, and on startup; never when you add an agent. An agent leaves the card as soon as it gets new work, and the card closes once none is left. **Keep them** remembers your choice: the card doesn't come back until another agent is spare. This replaces the offer to archive a done issue's agents (open ones close with this update).
- **Start queued work automatically**, a new checkbox under Rooms in **Settings** (off by default): once a room and its engine have space, the app starts the next queued work itself, and the Majordomo tells you it started. Off, the Majordomo still asks you first. Queued work that doesn't name an agent goes to whichever crew agent is free when it starts.
- **Fewer tokens for the Majordomo and agents.**
  - The Majordomo asks an agent when it needs to know something about a room's code, instead of reading and searching the repo itself. A question goes to a free agent of the room's crew (Claude or Antigravity), changes nothing, and never counts toward the room's limit or waits in its queue.
  - Its instructions no longer repeat what its tools already say: each rule the app enforces is stated once, in its tool, and the Harvest rules your CLAUDE.md already gives aren't repeated either.
  - `list_agents` shows the first 200 characters of each agent's last task (and the delegation id while it runs), not the whole running task. Other places that show the Majordomo a task again (the queue, check, briefings and reports) cut it at the same length.
  - Only the Majordomo has Harvest. Agents' chat sessions don't load it, so its tools and instructions no longer take room in every agent's context.
- **An issue is set to In Progress when its planning starts**, not only when its work is handed out. The app tells the Majordomo once, when a plan or work first puts the issue in flight in a room (a plan round says it once for all its planners), and only to move an issue that hasn't started yet, so rework after Done doesn't move it back. Queued work still keeps its status until it starts.
- **No Needs you items for work the Majordomo handed out, after its task ends.** What an agent does after its task was reported, cancelled or failed (a turn Claude starts by itself when background work ends, a reply after the 30-minute cap, an error, or its session failing) goes to the Majordomo, not to **Needs you**. Before, those raised **Finished** and error items the Majordomo already reported on, or should have. Once you write to the agent yourself, its chat is yours again: items come up as usual, and the Majordomo isn't told. Before, an agent reported at the cap still told the Majordomo about the chat you started with it.
- **Background work that ends is always noticed.** When Claude Code took a task off its list of background work before saying it ended, the app missed the end: the reminder to carry on didn't say how the work ended, and work that ended just as the agent's turn did could get its task reported before the agent picked up about it.
- **Archive** now waits while an agent is being set up for a task on another issue. Before, archiving it in the moment its session was being reset would archive it and cut off the task.
- **Dev servers run from the sidebar.** The app now runs each agent's dev server itself, from that agent's worktree, and lists it under **Running** in the sidebar, with **Open**, **Logs**, **Switch** and **Stop**. **Start dev server** in an agent's chat, **Switch** and the Majordomo all put that agent's server on the room's port, replacing the one there, so you can flip between branches on one address. A worker that starts its own leaves the other running and takes the next free port. Workers can't start dev servers in Bash or PowerShell any more; they're told to use the app's tool (Antigravity agents don't have it yet).
  - **Settings** has a new **Dev servers** section: each room's command, port and Node version, worked out from its files when left blank. A room without a `dev` script gets no server, and says why. Each room keeps its port once it's first used.
  - If a process left running from an agent's worktree holds the port, it's stopped; if another program holds it, starting fails and names the program.
  - Switching an agent's branch stops its server first and starts it again after. The question before restarting to update counts running dev servers too.
  - The Majordomo can list, start and stop dev servers when you ask (`list_dev_servers`, `start_dev_server`, `stop_dev_server`).
- **Agents don't leave processes behind.** When an agent's session ends, what it started and is still running is stopped, and stopping background work (cancel, Interrupt, a failed turn or archiving) stops what that work started too. At startup, on archive and when a session or its background work ends, the app also looks for processes still running from agents' worktrees and stops them. Each stop is noted in the agent's chat and told to the Majordomo; anything that won't stop is named, with how to stop it yourself (Task Manager on Windows). Only processes running code from an agent's worktree are stopped, so your own terminal or an editor open on a worktree is left alone. On Windows, a process started with a relative path (`node server.js`) can't be matched to its worktree, so it's named rather than stopped.
  - The Majordomo's `cancel` takes an agent's name, its new `stop_background` stops an agent's background work, and `list_agents` shows each agent's background work.
- **Time keeps counting while an agent waits on background work.** An issue's time now runs while its agent waits on work it left running in the background (a reviewer, a CI watch), until that work ends, with no cap. The Majordomo's own background work doesn't count.
  - Instead of the 30-minute cap, there's a check every 30 minutes for as long as the work runs. Nothing is stopped by itself: **Running** in the sidebar lists the agent as "Running 30+ min" (then 60+, 90+ …), with what's running and **Stop**, and the Majordomo is told the agent, issue, work and time, so it can tell whether the work is real or stuck. A task still open at the first check is reported then, as at the old cap; later checks are follow-ups, not more reports. After the computer sleeps, there's one check with the real time, not one per check missed.
  - When a task reported at a check later finishes, the Majordomo gets one "finished" message with the agent's final answer and branch, and `collect` gives that answer. None comes if you or the Majordomo stopped the work, or if you wrote to the agent yourself after the report.

## 0.14.0 — Fewer tokens, the Majordomo's model and effort, and token use in the Time tab

- **Reports that arrive together get one reply.** Reports from agents and the app's messages (a free slot, a permission prompt, time to log) that wait while the Majordomo replies now go in as one turn, instead of one turn each. Each still shows as its own card. Your own messages still each get a reply of their own, in order, and a report never goes ahead of a message you sent before it. Plans that arrive with other reports are still compared, and **Plans ready** names every task compared.
- **New session for the Majordomo.** A button in its chat header (and "New Majordomo session" in **Ctrl+K**) starts it on a fresh Claude session, after asking. The chat stays, but it starts with a short summary of the work under way (rooms, open issues and their plans, running and queued work) instead of the whole conversation. It's off while the Majordomo replies.
- **The Majordomo's model and effort** are on the Settings page: Default (Claude Code's), Opus, Fable, Sonnet or Haiku (each the family's latest), and effort Default (the model's), Low, Medium, High, Extra high or Max. A change applies from its next reply, without a new session; if Claude Code can't switch, the chat says so and it applies from the next new session.
- **The Majordomo reads each plan once.** Plans reach it whole (only one over 40,000 characters is cut, and the report says so), where before each was cut to 6,000 characters and its instructions had it fetch the whole plan again with `collect`, so most plans were in its context twice. A task's report now names the agent's branch too, and one cut at 3,000 characters says so. What an agent says after its task was reported at the 30-minute cap also arrives whole (it was cut to 3,000 characters without saying so).
  - `collect` on a task that's been reported gives the branch, worktree and uncommitted files, not the answer again, unless asked for it with `full: true` (for an answer the report says was cut). For a task not reported yet, it still gives the answer.
  - When the person picks the Claude agent's plan, the Majordomo tells that agent to go ahead with its plan and the changes chosen, instead of sending the plan back to it.
- **Long sessions compact at 200K tokens.** Every Claude session in chat, the Majordomo's included, summarises its conversation once it reaches 200K tokens. Before, on a 1M-token model like Opus 5.5 it almost never did, and sessions grew past 500K, all of it read again (from cache) on every call. An agent may now lose some earlier detail and read a file again. The Terminal tab follows your own Claude settings.
- **A fresh session for a new issue.** When the Majordomo hands an agent work or a plan on another Linear issue than the one it last handed it, the agent starts a fresh session, with the end of its chat so far as a recap, instead of carrying the old issue's context. More work on the same issue, and work with no issue, carry on in the same session.
- **Tokens per turn.** The app keeps what each agent's turns used in tokens, as Claude and Antigravity report it, and the **Time** tab shows today and the last 7 days, in all and per agent (the Majordomo first): cache reads, cache writes, input, output, and how many times a session compacted. Claude's numbers include subagents (like a reviewer), compaction and billed classifier calls; the first turn after a session resumes counts only the main agent's own calls. Antigravity doesn't say when it compacts. Kept for 90 days, in the app's database only.

## 0.13.1 — Tasks that wait for background work, and a tighter status bar

- The status bar drops the "5h" from each engine, as the 5-hour limit is the only one it shows: `● Claude 66% ↻5:20pm`. The tooltip, and what screen readers hear, still say it's the 5-hour limit.
- **Tasks wait for an agent's background work.** An agent that ends its turn with a command or subagent still running in the background (say, a reviewer, or a watch on CI) shows **Waiting on background work**, and its task stays open: the Majordomo gets a note saying what it waits on, not a report. When the work ends, Claude picks up on its own, and the task is reported when that turn ends. Before, the task was reported as finished when the first turn ended, and the follow-up was never reported.
  - If the work ends and the agent doesn't pick up within 5 seconds, the app tells it once. After 30 minutes of waiting, the Majordomo hears anyway, with what's still running, and hears later what the agent says when it picks up.
  - **Interrupt** (and the Majordomo's `cancel`) stops the background work and ends the task. Archiving and opening the terminal wait for it to end. A waiting agent can't be handed another task, and `check` lists what it waits on.
  - Agents are asked not to end a reply waiting on an outside check that nothing watches (like CI), but to wait for it in their turn or watch it in the background.

## 0.13.0 — Settings, agents that stay put, a shorter status bar and room limits

- **Settings page.** Open it with the ⚙ next to **+ Room**, from the command palette (**Ctrl+K**, "Settings"), or with **Ctrl+,**. Changes save as you make them, and values that don't fit (like a cap of 0) say why and aren't saved.
- **One cap per engine** (1–20, default 5) sets both how many of its turns run at once and how many tasks the Majordomo can have out on it. Raising it starts queued turns straight away; lowering it doesn't stop work under way. Caps you set before with the `engines.<engine>.concurrency` settings carry over.
- **Permission mode for new agents** (default **Auto**). Each agent's own mode stays in its chat header.
- **Do-not-disturb hours** moved from the top of **Needs you** to Settings. Needs you now says whether they're set (and on now), and clicking that opens Settings. Turning them off sends the summary of what was held at once.
- **Agents stay in the room they were created in.** The room menu in the chat header is gone, and the Majordomo no longer moves agents: asked to, it says so and uses or adds an agent in the other room, passing on what it knows of the work in its task. Moving never kept an agent's memory (it started a fresh session with a short recap), and agents moved before keep the room they're in now.
- **A shorter status bar.** Each engine shows its 5-hour limit left and when it resets, like `● Claude 5h 40% ↻3:40pm` (the time in the 12- or 24-hour style of the app's language), or just its name before it reports one and once the window has reset. The plan, the weekly limit and when it resets moved to the tooltip, which keeps everything it showed before. A failed login reads `● Claude: error`, with what's wrong in the tooltip.
- **Recheck** is a ⟳ button after the engines; it dims and spins while checking (it doesn't spin if you've asked Windows for less motion). **Update ready: restart** is now **↑ Restart to update**, on the right.
- Issue times left the status bar: the **Time** tab has every open issue with its time, the buttons to adjust it and **Done**, and the chat header still shows the time of the issue its agent is on.
- **A limit on issues in flight per room** (default 2), so one repo doesn't juggle overlapping branches and PRs. Set it in **Settings → Rooms** (1–20), and override it for any room (blank uses the default, 0 is no limit). An issue counts from when the Majordomo hands out work on it until it's done; plans, work without an issue and more work on an issue already in flight there don't. Lowering a limit stops nothing.
- When a room is full, the Majordomo's new work waits in the room's queue (kept across restarts) instead of starting, and the Majordomo leaves the issue out of In Progress in Linear until it starts. Nothing starts on its own: once the room and the engine both have space, the app sends the Majordomo one short message saying which queued work is next, and it asks you in chat whether to start it, starting it only if you say yes. It isn't told again about the same work until the room's queue changes (work starts, is dropped or moved) or the room fills up and frees again, nor while that message still waits for it; it's told again after a restart. Starting runs the hand-off as it was given. Queued work that can't start (its agent was archived, say) is passed over, so it doesn't hold the room. An agent with queued work isn't asked to plan another issue, which would keep its work from starting.
- A badge on each room's sign in the sidebar shows how full it is ("2/2 · 1 queued"); hovering it lists the issues in flight and queued. Rooms without a limit, or with nothing in flight or queued, show none.
- The Majordomo's `list_rooms` shows each room's issues in flight, limit and queue. Its new tools act on them when you ask in chat: `list_queue`, `start_queued` (with `force` to start anyway in a full room), `move_queued`, `drop_queued`, and `release_issue` to stop counting an abandoned issue (it counts again if handed out again). When it learns an issue's PR merged, it sets the issue to done and calls `issue_done`.
- Marking an issue that's in flight done with no time open now records it as done (so it leaves its room's count) instead of only saying there's nothing to log. Doing so twice in a row still logs once.
- Updating starts every room at zero: issues handed out before this version don't count until they're handed out again.

## 0.12.0 — Auto mode, and reports apart in chat

- **Agents run in auto mode.** A classifier approves each tool call, blocks what looks risky, and asks you only when it can't tell. New agents start in it, and agents on the old **Ask before every tool** default (the Majordomo too) switch to it; ones set to **Accept file edits** or **Plan only** stay as they are. **Ask before every tool** is still in each chat's mode menu. Antigravity agents use `agy`'s own auto mode, and won't start (saying why) if `agy` doesn't offer it.
- A call auto mode blocked says so on its tool card, with the reason. A prompt it hands over to you says why it asked.
- If Claude runs in another mode than the one set (say, auto mode isn't available on your plan or model), the chat says so. A mode Claude refuses when you switch isn't saved, and a session that reports a mode approving everything is stopped.
- Linear and Harvest actions outside the short list that runs on its own (deleting, comments, money, timers, editing entries, merging, and any tool the connectors add later) still ask you: auto mode's classifier never decides them.
- The Majordomo may answer a tool prompt for you (with `answer_permission`) on work it handed out to an agent in auto mode. It hears about those, and the agent's chat says it answered, and why. It never approves a plan, and leaves to you: an agent asking to go ahead with its plan, a planner's prompts, prompts from your own `ask` rules, questions only you can answer, Linear and Harvest actions, and agents not set to **Auto**. Work after a plan still waits for your reply.
- An Antigravity session is stopped if `agy` switches itself to any other mode than the one set, not only to one that approves by itself. Leaving plan mode after you approve the plan is fine, and the agent's mode menu then shows the mode it moved to (Claude too).
- A permission prompt Claude stops waiting on (say, it cancelled the call) leaves the chat and Needs-you straight away, instead of staying until the reply ends.
- A message that couldn't go out (say, the session had just ended) no longer keeps holding one of its engine's running slots. A Claude session that can't keep Linear and Harvest asking first stops and says so.
- The Terminal tab starts Claude in the agent's permission mode too. Before, it started in your own default mode.
- Messages from an agent, the Majordomo or the app show as a card on the left with the sender's name, apart from your own messages. Long ones (600 characters or more) are folded to the sender and first line. A combined plan report names every sender ("Pip & Moss").
- Report cards and the Majordomo's queue name each agent with its room, as it is now ("Pip · garden", or "Pip · garden & Moss · shed"), so a move or rename shows at once. Messages from the app, the Majordomo's tasks, older messages and archived agents show the name as stored.
- The Majordomo's queue has a height limit and scrolls, and shows queued reports as a one-line preview. Nothing spills over the status bar any more, and its time panel still opens upwards.
- The chat follows a reply as it streams only while you're at the bottom. Scroll up and it stays put, with **Jump to latest**; opening a chat, sending, and coming back from the terminal jump to the latest.
- Up to 5 turns per engine run together (was 3). The `engines.claude.concurrency` and `engines.antigravity.concurrency` settings still change it.
- The Majordomo can have 5 tasks out per engine (was 5 in all), so a busy Claude no longer stops Antigravity planning. When an engine is full, it's told which one.
- Hovering an engine in the status bar says where its usage comes from: Claude Code's updates when a Claude agent replies (Recheck only checks the sign-in), Antigravity's on Recheck.

## 0.11.0 — Install from GitHub, and automatic updates

- Install from the latest GitHub release instead of building the installer yourself.
- The installed app updates itself: it checks for a new release when it starts and every 10 minutes, downloads it in the background, and shows **Update ready: restart** in the status bar. It never restarts on its own; a download left waiting is applied the next time the app starts.
- Pushing a version tag (like `v0.11.0`) builds the installer on GitHub and publishes the release.
- CI runs on every pull request (when it's opened and on each push to it) and on merges into `main`, not on pushes to branches without one, and not for changes to Markdown or `docs/` only. It now passes on Windows and Linux.

## 0.10.1 — Fixes

- Switching Claude accounts while the app runs now shows within a minute: the sign-in is checked again at most once a minute while agents work. Before, the limits that come with every reply kept the check from ever running, so the old account's plan and limits stayed until a Recheck.
- A reply is marked stopped only when Claude says it was cut short. A stop (Interrupt, Esc or Ctrl+Enter) that arrived just as a reply finished used to mark the next reply as stopped, which also hid its Needs-you item.

## 0.10.0 — Clearer permission prompts

- Permission prompts say in plain words what the agent wants to do: create, overwrite or edit a file (named relative to its own folder), run a command, fetch a site, or use a connector. The change shows up front (the diff, the file's contents, or the full command with the agent's description); the raw request is a click away.
- Prompts flag what deserves a second look: a file outside the agent's folder (with its full path), replacing a whole file, and commands that delete files, push, force-push, discard work or rewrite git history, change things on GitHub, reach the network, or publish a package. They say the flags are a quick check that can miss things, and label a command's description as the agent's own words. Still Allow or Deny, once per request.
- Ctrl+Enter to the Majordomo now stops the reply under way (cancelling any prompt or question it was waiting on) and sends yours next, ahead of the queue; two in a row keep their order. Steering it instead left Claude to decide whether the message joined that reply, which could count a queued report toward the wrong one.
- `npm audit`: the Claude SDK's webhook helper is updated (1.4.2), which drops a vulnerable signing library. The warnings left are in build tools only; see Known issues.

## 0.9.0 — The Majordomo's queue, a command palette, and the Time tab

- **The Majordomo takes one message at a time.** While it's replying, Enter queues your message (agents' reports and the app's messages queue too); each goes in when the reply ends and gets a reply of its own. The queue shows under the chat, and × takes one of yours back to edit. Ctrl+Enter sends now instead, steering the reply under way, as in Claude Code. If the app closes first, your queued words stay in the chat, marked unsent.
- Because each reply now answers one message, the app knows exactly which reply compared the plans and which issue a reply counts toward. A reply you queued while the comparison was still being written doesn't count as choosing a plan.
- **Ctrl+K command palette:** jump to an agent, Needs you or Time, or add a room or an agent to a room.
- **Time tab** in the sidebar: today's total, every issue with open time (with the manual buttons and Done), and what's been handed to the Majordomo to log, one line per day.
- Each agent's chat shows the Linear issue it's on, linked, with its time so far.
- **Plans ready** in Needs you (with a notification) when the Majordomo's comparison waits for your choice, until you reply. It replaces that reply's "finished" item.
- When an issue is done, Needs you offers to archive the agents that worked on it. Their branches, commits and chats are kept.
- A half-typed message stays in its chat when you switch agents, and across restarts.
- Diffs in tool cards have syntax colours (highlight.js, through lowlight).

## 0.8.0 — The app keeps the time per issue

- The app keeps the time per Linear issue, instead of timing each task. It counts an agent working on the issue (not while it waits on a permission prompt), the Majordomo's replies about the issue (not its other replies, even while the issue waits on you), and you while the window is in front with the issue's chat open: an agent's on it, or the Majordomo's while the issue waits on you, from when the Majordomo hears back about it until your next message about it. Your messages about the issue count too; the Majordomo says which issue each is about (a new `about_issue` tool, or `plan` and `delegate` with the issue).
- A gap with no activity counts only if you or an agent were active again within 10 minutes; otherwise the time stops at the last activity.
- Each open issue's time shows in the status bar. Click it to add or take off 5, 10 or 15 minutes by hand, or to mark it Done.
- Time is logged when the issue is done: from the Done button (the Majordomo then sets it to Done in Linear), or when the Majordomo marks it done (a new `issue_done` tool). It logs one Harvest entry per day worked. Work after that is rework, kept and logged as an entry of its own. Entries the Majordomo didn't get before a quit are handed over on the next start.
- The Majordomo moves an issue to In Progress when it hands out the work (the app reminds it), and closes it with the team's own completed status, whatever that team calls it.
- Reports and app messages that reach the Majordomo mid-reply now wait until it finishes, then each gets a reply of its own. That way, which reply compared the plans, and which issue a reply counts toward, is always known. Your own messages still go straight in.
- Only the Majordomo logs time without asking: other agents' `log_time` asks first, so nothing is logged twice.
- Database migration 007 adds the issue time tables and drops the old per-task time columns from delegations.

## 0.7.0 — Plan first, then Claude works; time per issue

- The Majordomo plans before doing. A new `plan` tool asks a Claude and an Antigravity agent in the room to plan a goal separately; the Majordomo hears back once both are in and compares them for you: what they agree on once, where they differ side by side. Questions go to the agent whose plan they're about (`delegate` with `phase: 'plan'`).
- Work goes only to Claude agents, and only once you've written to the Majordomo after the agent's latest plan reached it (for plans asked together, the comparison of all of them), for the same issue; or for a short, direct command (`direct: true`). An `ask_papa` answer doesn't count, since it may be about something else. Plan reports lost to a quit or a failed send are sent again on the next start. Antigravity only plans and researches.
- Tasks can name a Linear issue. Work on it happens on Linear's branch for it: the agent's worktree switches to that branch (from the remote, or the remote's default branch, as /start does), and refuses if there are uncommitted changes or another agent is on it. The agent's unused `estate/` branch is deleted only if it has nothing of its own.
- Time per issue: Harvest runs one timer at a time, so the app records when each agent actually worked on each issue and, as each task finishes, tells the Majordomo the hours to log, one Harvest entry per issue. Different issues worked on at once each get their full time; overlapping work on one issue counts once, including against time already logged. Tasks running when you quit are logged on the next start; after a crash, when they stopped is unknown, so that time isn't counted.
- The estate's Claude agents use some of your claude.ai Linear and Harvest tools without asking (in each session's own settings layer, not your settings files): looking things up, creating and updating issues, and logging finished time entries. Everything else still asks, including deleting, comments and anything else that notifies people, money, projects and clients, timers, editing time entries, sharing and merging, and any tool the connectors add later. Your own deny and ask rules still win.
- Antigravity agents now run with `"toolPermission": "proceed-in-sandbox"` in your `agy` settings: commands that run in `agy`'s sandbox go ahead without asking, and without a sandbox it asks as before. `always-proceed`, and any value the app doesn't know asks first, is still refused.
- The status bar shows every engine the same way: its plan, then how much of its weekly and 5-hour limits is left (hover for when they reset). Claude reports its limits with each reply and Antigravity its plan with each session, so the last ones known are kept across restarts, and forgotten when you sign out or switch to another account.
- Fix: tables in chat no longer break words mid-word.

## 0.6.0 — Antigravity agents

- Agents can now run on Google's **Antigravity CLI** (`agy`) as well as Claude Code. Pick the engine when adding an agent; Antigravity agents carry a label in the sidebar and chat header. The status bar shows each engine's sign-in, and Antigravity's weekly Gemini quota left.
- The app talks to `agy acp` (the Agent Client Protocol: JSON-RPC over stdin and stdout), with no new dependency. Chat, streaming replies, tool cards, Allow/Deny, interrupt, steering, resume and the Terminal tab all work as they do for Claude.
- Safety:
  - Every Antigravity session is set to the app's permission mode (Ask before every tool, Accept file edits, or Plan only), never `auto`, where a classifier approves actions. If `agy` won't switch, or switches itself to another mode later, the session stops.
  - Permission prompts are answered "allow once" or "deny once", never "always" (which would change your `agy` settings).
  - It won't start Antigravity agents while your `agy` settings run actions without asking (`toolPermission` set to `always-proceed` or `proceed-in-sandbox`), or on a login that reports no Google plan (an API key or cloud project).
  - Chat agents start with `--disable-telemetry`. The terminal's `agy` starts in the agent's mode and model, not your own defaults.
- The majordomo can hand a task to a new agent on a chosen engine (`delegate` takes `engine`), and `list_agents` shows each agent's engine and which engines are ready. The majordomo itself stays on Claude.
- The adapter contract suite runs against a fake Antigravity in CI, and against the real `agy` with `npm run test:live` (it passed: sign-in, reply, allow, deny, interrupt, send again, stop, resume).

## 0.5.2 — Markdown in chat

- Chat messages (yours, the agents', and replies as they stream in) are shown as Markdown: GitHub flavour (tables, task lists, strikethrough), with a single line break kept as typed. HTML in a message shows as text and is never rendered. https:// links open in your browser; other links show as plain text, and images show as their description, since the app loads nothing from the network.
- The Needs-you panel shows finished work and the majordomo's questions as Markdown too, with their line breaks kept. Error messages stay as written, since they aren't Markdown. Windows notifications show the plain words, with the Markdown symbols and any HTML tags removed.
- **Enter** sends; **Shift+Enter** makes a new line. Enter while an input method is still composing a character only finishes the character.
- The message box clears once a message is sent. It used to put the text back every time; now it does only if sending fails.
- New dependencies: `react-markdown`, `remark-gfm`, `remark-breaks` (no telemetry).

## 0.5.1 — Installable on Windows

- `npm run make` builds a working installer (`TwoMaggotsEstateSetup.exe`, Squirrel, per-user). The packaged app now carries its runtime modules (better-sqlite3, node-pty, the Agent SDK and their dependencies, listed once in `runtime-modules.mjs`), without build-only files, other platforms' binaries, or the SDK's bundled Claude Code (it uses your installed `claude`).
- Notifications are tied to the installed app's Start Menu shortcut, so clicking one starts it. Only one copy runs per data folder: a second launch brings the open window forward, and shows Needs you if anything is waiting.
- Fixes from a review:
  - Tasks the majordomo handed out no longer stay "running" forever. That happened when the app quit mid-task (they're closed on the next start) and when a queued agent was interrupted or stopped. Five such leftovers would have blocked new delegations.
  - Two quick clicks on Terminal no longer start two terminals on one session.
  - A message sent mid-turn that the engine runs as a turn of its own now holds a concurrency slot, and the agent counts as busy.
  - Archive refuses while the agent is working, so a file written while it stops can't be lost unasked.
  - Removing a room refuses while one of its agents has a terminal open.
  - The archive and move confirmations say that files git ignores (like `.env`) are deleted with the worktree.
  - A delegated agent that waited in the queue and then failed to start now closes its task, and the majordomo hears.
  - When a turn or session ends while the majordomo waits on `ask_papa`, the question closes and the tool gets "no answer" instead of hanging.
  - If handing a session to the terminal fails, chat keeps it instead of the agent staying stuck "in the terminal".
  - Archive and move re-check that the agent didn't start working while they checked its worktree.
  - A notification for an agent that has since been archived is ignored.
- The Terminal tab now runs on node-pty's own ConPTY (`useConptyDll`) and ends its process tree with `taskkill`. node-pty's default kill forks a helper, which the packaged app forbids, so closing a terminal left `claude` running and the worktree locked.

## 0.5.0 — Phase 4: Notifications

- **Needs you**: one list of everything waiting on you (permission prompts, the majordomo's questions, errors, finished turns), stored in a new `needs_you` table. Open it from the sidebar; Allow/Deny there works the same as in chat.
- Windows notifications for each new item; clicking one brings the app forward and opens that agent. The taskbar icon shows the open count, and the window flashes when it's in the background.
- Kept quiet: no "finished" item for the agent you're looking at, opening an agent's chat clears its finished and error items, and work the majordomo handed out reports to the majordomo instead of to you.
- Do-not-disturb hours (set at the top of the Needs-you panel): notifications wait silently, the badge still counts, and one summary follows when the hours end.
- The majordomo's `ask_papa` tool: asks you a question (with optional choices), notifies you, and waits for the answer, from the Needs-you panel or its chat.
- Rooms and the data folder are stored as full real paths. On Windows, short names like `JOHNDO~1` made Claude Code treat files in the agent's own folder as outside it, so even "Accept file edits" asked about every write.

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
