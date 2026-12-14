# Architecture

```
renderer (React, sandboxed)  ──window.estate──▶  preload  ──IPC (zod-validated)──▶  main
                                                                                   │
                                                          core: AgentManager ─ RoomRegistry ─ db
                                                                  │
                                                          engines/<id> (adapter contract)
                                                                  │
                                                          vendor CLI on the person's login
```

- **Renderer** never touches Node. ESLint blocks imports of `node:*`, `electron`, native modules, `core/` and `main/` from `src/renderer`.
- **IPC**: one invoke channel (`estate:invoke`) and one event channel (`estate:event`). Payload schemas live in `src/shared/ipc.ts`.
- **Engines** implement `EngineInfo` from `src/core/engines/types.ts`. Only the adapter knows its vendor's wire format; everything above sees `AgentEvent`. The office (phase 2) animates from `AgentStatus` only.
- **AgentManager** starts sessions on demand (resuming the stored session id), persists the transcript, and holds open permission prompts (the ones auto mode's classifier hands over) until the person answers in the UI, or the majordomo answers for them. Nothing else approves, and nobody but the person approves a plan.
- **LeadService** (`src/core/lead`) gives the majordomo its tools and gates each hand-out: a plan the person answered (on that issue, by any agent in the room), the room's limit on issues in flight (an issue that's Urgent in Linear skips it, never the engine cap), and a free agent (urgent work may bring in a helper, archived once its issue is done or released). Steps the person approved ahead of time (`decided` with `approves`) are kept per issue in `issue_approvals`. What each message is about (the decisions it asked, answered or replied to, and the rooms) is kept in `message_links`, which closes cards, greys replied messages and checks that an agent gets only its own part of a message.
- **NeedsYouService** (`src/core/notify/needs-you.ts`) keeps what waits on the person. Whether a decision they answered is being seen to (`inHand`) is worked out from `message_links`, the majordomo's queue and the tasks each time the list is published, never stored, so a restart can't leave one hidden. The list has every open item: the window shows those `waitsOnPerson` is true for, and the chat uses the rest to mark what each message asked.
- **Every spawned agent** gets its env from `buildAgentEnv()` (`src/core/env.ts`), which strips API keys.
- **db** (`src/core/db`) is the only code that runs SQL. Migrations are `src/core/db/migrations/*.sql`, applied in name order.
