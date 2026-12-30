import { defineConfig } from "vitest/config";

/**
 * NEXUS's backend/shared test configuration (Sprint 8).
 *
 * Scope deliberately excludes `src/` (the React renderer) — this sprint's
 * automated tests focus on objective understanding, planning,
 * observation, adaptive recovery, task context, and completion
 * intelligence, all of which live in `backend/` and `shared/`. These run
 * under plain Node, never a browser/jsdom environment.
 *
 * `setupFiles` stubs the one Node API boundary that doesn't exist outside
 * a real Electron process — the `electron` module itself — which
 * backend/db/client.ts imports unconditionally at module load time (see
 * test/setup.ts for why and exactly what's stubbed). Nothing else about
 * the backend is mocked by this config; individual test files mock the
 * Windows-Agent-specific modules they need to (see test/README.md).
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["backend/**/*.test.ts", "shared/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
    testTimeout: 15_000,
  },
});
