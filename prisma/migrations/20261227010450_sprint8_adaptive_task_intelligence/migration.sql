-- CreateTable
CREATE TABLE "TaskReplan" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "atStepOrder" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "previousSteps" JSONB NOT NULL,
    "newSteps" JSONB NOT NULL,
    "accepted" BOOLEAN NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaskReplan_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Task" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "instruction" TEXT,
    "objective" TEXT,
    "risks" JSONB,
    "requiredResources" JSONB,
    "completionCriteria" TEXT,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "lastError" TEXT,
    "assumptions" JSONB,
    "replanCount" INTEGER NOT NULL DEFAULT 0,
    "maxReplans" INTEGER NOT NULL DEFAULT 2,
    "completionSummary" TEXT,
    "fullyVerified" BOOLEAN NOT NULL DEFAULT false,
    "conversationId" TEXT,
    "agentSessionId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Task_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_agentSessionId_fkey" FOREIGN KEY ("agentSessionId") REFERENCES "AgentSession" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Task" ("agentSessionId", "completionCriteria", "conversationId", "createdAt", "description", "id", "instruction", "lastError", "objective", "requiredResources", "risks", "sensitive", "status", "title", "updatedAt") SELECT "agentSessionId", "completionCriteria", "conversationId", "createdAt", "description", "id", "instruction", "lastError", "objective", "requiredResources", "risks", "sensitive", "status", "title", "updatedAt" FROM "Task";
DROP TABLE "Task";
ALTER TABLE "new_Task" RENAME TO "Task";
CREATE INDEX "Task_status_idx" ON "Task"("status");
CREATE INDEX "Task_createdAt_idx" ON "Task"("createdAt");
CREATE INDEX "Task_conversationId_idx" ON "Task"("conversationId");
CREATE TABLE "new_TaskStep" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "order" INTEGER NOT NULL,
    "description" TEXT NOT NULL,
    "requiresApproval" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "actionKind" TEXT,
    "actionParameters" JSONB,
    "expectedOutcome" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "pendingAgentActionId" TEXT,
    "alternativeActionKind" TEXT,
    "alternativeActionParameters" JSONB,
    "isReplanned" BOOLEAN NOT NULL DEFAULT false,
    "observation" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TaskStep_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_TaskStep" ("actionKind", "actionParameters", "attemptCount", "createdAt", "description", "expectedOutcome", "id", "lastError", "order", "pendingAgentActionId", "requiresApproval", "status", "taskId", "updatedAt") SELECT "actionKind", "actionParameters", "attemptCount", "createdAt", "description", "expectedOutcome", "id", "lastError", "order", "pendingAgentActionId", "requiresApproval", "status", "taskId", "updatedAt" FROM "TaskStep";
DROP TABLE "TaskStep";
ALTER TABLE "new_TaskStep" RENAME TO "TaskStep";
CREATE INDEX "TaskStep_taskId_idx" ON "TaskStep"("taskId");
CREATE UNIQUE INDEX "TaskStep_taskId_order_key" ON "TaskStep"("taskId", "order");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "TaskReplan_taskId_idx" ON "TaskReplan"("taskId");
