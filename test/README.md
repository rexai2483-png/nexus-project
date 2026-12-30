# NEXUS automated tests (Sprint 8)

Run with `npm test` (= `vitest run`). Everything here runs on Linux, in
plain Node, with no Electron window and no real Windows Agent — which
matters for how to read what these tests do and don't prove:

## What's real

- **Validation/schema/planning logic** (`backend/ai/schema.test.ts`,
  `backend/ai/replanEngine.test.ts`, `shared/types/taskOrchestration.test.ts`)
  is pure TypeScript with zero OS dependency. These tests run identically
  on Linux, macOS, or Windows and are a genuine, complete check of
  objective understanding, plan validation, and completion summarization.
- **The database and orchestrator** (`backend/services/*.test.ts`) run
  against a real, temporary SQLite file through the real Prisma client
  and the real `taskService`/`taskOrchestratorService`/`activityService`
  code — not a hand-rolled fake of the database layer. See
  `test/dbTestUtil.ts`.

## What's faked, and why

- `backend/agent/__mocks__/agentManager.ts` replaces the one module that
  talks to an actual Windows Agent OS process (`nut-js` mouse/keyboard
  control, real window enumeration, a real screenshot). That process
  cannot exist on this Linux sandbox, with or without a test framework —
  faking it is the correct boundary, not a shortcut, and Sprint 7 already
  covers `agentManager`'s own approval-gating logic on its own terms.
  Everything downstream of it in these tests (the task orchestrator, the
  approval records, the database, the AI schema validation) is real.
- `backend/ai/providerFactory.ts` / `backend/ai/replanEngine.ts` are
  mocked in `taskOrchestratorService.test.ts` specifically for the
  adaptive-recovery tests, so a test can assert exactly what the
  orchestrator does with a given AI proposal (including "propose nothing
  safe" and "propose the same action again") without depending on a real
  model call or a live `ANTHROPIC_API_KEY`.
- The `electron` module itself is stubbed in `test/setup.ts` purely
  because `backend/db/client.ts` reads `app.getAppPath()`/`getPath()` at
  import time; nothing Electron-specific is exercised or claimed by any
  test.

## What this does NOT prove

No test here drives an actual Windows desktop, a real Notepad/Calculator/
Explorer/Paint process, real mouse/keyboard input, or a real cloud AI
response. That is Windows-only, manual/exploratory validation territory —
see the Sprint 8 completion report for what was (and wasn't) verified by
hand on real Windows hardware. Treat every "LAUNCH_APP succeeds" or
"an app is unavailable" result in these tests as "the orchestrator
correctly reacts to the Windows Agent reporting X", not as "NEXUS was
observed launching a real application."
