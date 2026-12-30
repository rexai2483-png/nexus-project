import os from "node:os";
import { vi } from "vitest";

/**
 * Global test setup — runs once before every test file in this project
 * (see vitest.config.ts's `setupFiles`).
 *
 * `backend/db/client.ts` imports `{ app } from "electron"` and calls
 * `app.getAppPath()` at MODULE LOAD TIME (not inside a function) to
 * compute `migrationsDir`, so simply setting `DATABASE_URL` is not
 * enough to import it outside a real Electron process — the bare
 * `electron` package resolves to a string (the Electron binary path) when
 * required from plain Node, and `"a string".getAppPath` throws
 * immediately on import. This stub is the one, intentional substitution
 * every backend test relies on: a fake `app` whose `getAppPath()` points
 * back at this real project root (so `prisma/migrations` resolves
 * correctly) and whose `getPath()` returns the OS temp dir (never used in
 * practice by tests, which always set `DATABASE_URL` explicitly before
 * importing the client — see test/dbTestUtil.ts). It stubs the Electron
 * *shell*, never any NEXUS business logic.
 */
vi.mock("electron", () => ({
  app: {
    getAppPath: () => process.cwd(),
    getPath: () => os.tmpdir(),
  },
}));
