import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Spins up a real, throwaway SQLite database for one test file: a fresh
 * temp file, every Prisma migration applied via the SAME bootstrap path
 * backend/db/migrate.ts uses for a freshly packaged build (not the
 * `prisma` CLI, which isn't available at test time either) — so these
 * are genuine integration tests against real Prisma/SQLite, not an
 * in-memory fake of the database layer.
 *
 * `DATABASE_URL` must be set BEFORE `backend/db/client.ts` is first
 * imported (it resolves the connection string at module load time), and
 * ES module imports are hoisted ahead of ordinary statements — so every
 * caller MUST reach backend modules through a dynamic `await import(...)`
 * after calling this, never a static top-level `import`. See
 * test/README.md.
 */
export async function createTestDatabase() {
  const dbPath = path.join(os.tmpdir(), `nexus-test-${randomUUID()}.db`);
  process.env.DATABASE_URL = `file:${dbPath}`;

  const migrate = await import("../backend/db/migrate.js");
  await migrate.applyPendingMigrations(process.env.DATABASE_URL, path.join(process.cwd(), "prisma", "migrations"));

  const client = await import("../backend/db/client.js");

  return {
    prisma: client.prisma,
    async cleanup(): Promise<void> {
      await client.disconnectDatabase();
      fs.rmSync(dbPath, { force: true });
    },
  };
}

/** Polls `getTask` until the task reaches one of `statuses` or `timeoutMs` elapses — the test-side equivalent of the dashboard's own polling, since `runTask()` intentionally returns before the background loop finishes. Throws (failing the test with a clear message) on timeout rather than hanging. */
export async function waitForTaskStatus(
  getTask: (taskId: string) => Promise<{ status: string } | null>,
  taskId: string,
  statuses: string[],
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  for (;;) {
    const task = await getTask(taskId);
    if (task && statuses.includes(task.status)) return;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Task ${taskId} did not reach [${statuses.join(", ")}] within ${timeoutMs}ms (last status: ${task?.status ?? "not found"}).`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
