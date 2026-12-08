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
- **Every spawned agent** gets its env from `buildAgentEnv()` (`src/core/env.ts`), which strips API keys.
- **db** (`src/core/db`) is the only code that runs SQL. Migrations are `src/core/db/migrations/*.sql`, applied in name order.
