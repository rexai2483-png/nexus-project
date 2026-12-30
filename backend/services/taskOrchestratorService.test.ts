import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, waitForTaskStatus } from "../../test/dbTestUtil";
import type { StructuredPlan, StructuredPlanStep } from "../ai/schema";

/**
 * Sprint 8 integration tests for the task orchestrator: observation,
 * adaptive recovery (replanning), the task-step approval gate, task
 * context preservation, and completion intelligence. See
 * test/README.md for exactly what's real here (the database, the
 * orchestrator, the approval records) versus faked (the Windows Agent
 * itself, via backend/agent/__mocks__/agentManager.ts, and the AI
 * replanning call, mocked per-test below so each scenario is
 * deterministic).
 *
 * Every backend module is loaded via dynamic `import()` inside
 * `beforeAll`, AFTER `createTestDatabase()` has set `DATABASE_URL` —
 * see test/dbTestUtil.ts for why a static top-level import would read
 * a real/default database path instead.
 */

vi.mock("../agent/agentManager");
vi.mock("../ai/providerFactory", () => ({ createAiProvider: vi.fn(() => ({ name: "fake", model: "fake" })) }));
vi.mock("../ai/replanEngine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai/replanEngine.js")>();
  return { ...actual, runReplanTurn: vi.fn() };
});

let prisma: Awaited<ReturnType<typeof createTestDatabase>>["prisma"];
let cleanupDb: () => Promise<void>;
let taskService: typeof import("./taskService.js");
let orchestrator: typeof import("./taskOrchestratorService.js");
let fakeAgentManager: typeof import("../agent/agentManager.js") & {
  __scenario: import("../agent/__mocks__/agentManager.js").FakeAgentScenario;
  __reset: () => void;
};
let providerFactory: typeof import("../ai/providerFactory.js");
let replanEngine: typeof import("../ai/replanEngine.js");

beforeAll(async () => {
  const db = await createTestDatabase();
  prisma = db.prisma;
  cleanupDb = db.cleanup;

  taskService = await import("./taskService.js");
  orchestrator = await import("./taskOrchestratorService.js");
  fakeAgentManager = (await import("../agent/agentManager.js")) as unknown as typeof fakeAgentManager;
  providerFactory = await import("../ai/providerFactory.js");
  replanEngine = await import("../ai/replanEngine.js");
});

afterAll(async () => {
  await cleanupDb();
});

beforeEach(() => {
  fakeAgentManager.__reset();
  vi.mocked(providerFactory.createAiProvider).mockReturnValue({ name: "fake", model: "fake" } as never);
  vi.mocked(replanEngine.runReplanTurn).mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
  fakeAgentManager.__reset();
});

/** Creates a real Conversation + Task/TaskSteps via the real taskService, the same way conversationService.sendMessage does once the AI proposes a plan. */
async function createTask(plan: StructuredPlan, options: { sensitive?: boolean } = {}) {
  const conversation = await prisma.conversation.create({ data: {} });
  return taskService.createTaskFromPlan({
    conversationId: conversation.id,
    instruction: "test instruction",
    sensitive: options.sensitive ?? false,
    plan,
  });
}

function step(partial: Partial<StructuredPlanStep> & Pick<StructuredPlanStep, "description">): StructuredPlanStep {
  return {
    requiresApproval: false,
    actionKind: null,
    actionParameters: null,
    alternativeActionKind: null,
    alternativeActionParameters: null,
    expectedOutcome: null,
    ...partial,
  };
}

function plan(steps: StructuredPlanStep[], overrides: Partial<StructuredPlan> = {}): StructuredPlan {
  return {
    title: "Test task",
    objective: "Test objective",
    steps,
    requiredResources: [],
    risks: [],
    completionCriteria: "n/a",
    assumptions: [],
    ...overrides,
  };
}

describe("observation + completion intelligence: LAUNCH_APP", () => {
  it("observes the active window and completes + verifies when the app comes up", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    const task = await createTask(
      plan([step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" }, expectedOutcome: "Notepad is running." })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(final?.fullyVerified).toBe(true); // nothing verifiable was claimed — nothing to contradict.
    expect(final?.steps[0].status).toBe("COMPLETED");
    expect(final?.steps[0].observation).toMatch(/Notepad/);
  });

  it("fails (never completes) when the app launches but never comes up, after bounded retries", async () => {
    fakeAgentManager.__scenario.neverConfirmsRunningFor = new Set(["notepad"]);
    const task = await createTask(plan([step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } })]));

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.steps[0].attemptCount).toBe(3); // MAX_STEP_ATTEMPTS
  });
});

describe("adaptive recovery: application unavailable triggers a replan", () => {
  it("supersedes the failed step, applies the AI's alternative, and completes — preserving the already-completed step", async () => {
    fakeAgentManager.__scenario.launchFailsFor = new Set(["paint"]);
    vi.mocked(replanEngine.runReplanTurn).mockResolvedValueOnce({
      rationale: "Paint is not installed; Notepad is available and serves a similar purpose.",
      steps: [step({ description: "Launch Notepad instead.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } })],
    });

    const task = await createTask(
      plan([
        step({ description: "Launch Notepad first.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } }),
        step({ description: "Launch Paint.", actionKind: "LAUNCH_APP", actionParameters: { appId: "paint" } }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(final?.replanCount).toBe(1);

    const [first, superseded, replacement] = final!.steps;
    expect(first.status).toBe("COMPLETED"); // never touched by the replan that happened after it.
    expect(superseded.status).toBe("SKIPPED");
    expect(superseded.lastError).toMatch(/Superseded by adaptive recovery/);
    expect(replacement.description).toBe("Launch Notepad instead.");
    expect(replacement.isReplanned).toBe(true);
    expect(replacement.status).toBe("COMPLETED");

    expect(final?.replans).toHaveLength(1);
    expect(final?.replans?.[0].accepted).toBe(true);
    expect(final?.replans?.[0].newSteps).toEqual(["Launch Notepad instead."]);
  });

  it("declines and fails normally when the AI proposes no safe alternative", async () => {
    fakeAgentManager.__scenario.launchFailsFor = new Set(["paint"]);
    vi.mocked(replanEngine.runReplanTurn).mockResolvedValueOnce({ rationale: "No approved app can substitute for Paint.", steps: [] });

    const task = await createTask(plan([step({ description: "Launch Paint.", actionKind: "LAUNCH_APP", actionParameters: { appId: "paint" } })]));

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.replanCount).toBe(1);
    expect(final?.replans?.[0].accepted).toBe(false);
    expect(final?.steps[0].status).toBe("FAILED"); // never silently marked SKIPPED/COMPLETED.
  });

  it("declines a proposal that just repeats the exact same failed action", async () => {
    fakeAgentManager.__scenario.launchFailsFor = new Set(["paint"]);
    vi.mocked(replanEngine.runReplanTurn).mockResolvedValueOnce({
      rationale: "Try again.",
      steps: [step({ description: "Launch Paint again.", actionKind: "LAUNCH_APP", actionParameters: { appId: "paint" } })],
    });

    const task = await createTask(plan([step({ description: "Launch Paint.", actionKind: "LAUNCH_APP", actionParameters: { appId: "paint" } })]));
    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.replans?.[0].accepted).toBe(false);
  });

  it("stops asking once the replan limit is reached, and never loses the step that already completed", async () => {
    fakeAgentManager.__scenario.launchFailsFor = new Set(["paint", "calculator", "explorer"]);
    vi.mocked(replanEngine.runReplanTurn)
      .mockResolvedValueOnce({ rationale: "Try Calculator.", steps: [step({ description: "Launch Calculator.", actionKind: "LAUNCH_APP", actionParameters: { appId: "calculator" } })] })
      .mockResolvedValueOnce({ rationale: "Try Explorer.", steps: [step({ description: "Launch Explorer.", actionKind: "LAUNCH_APP", actionParameters: { appId: "explorer" } })] });

    const task = await createTask(
      plan([
        step({ description: "Launch Notepad first.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } }),
        step({ description: "Launch Paint.", actionKind: "LAUNCH_APP", actionParameters: { appId: "paint" } }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"], 10_000);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.replanCount).toBe(2); // Task.maxReplans defaults to 2.
    expect(replanEngine.runReplanTurn).toHaveBeenCalledTimes(2); // never asked a third time.
    expect(final?.steps[0].status).toBe("COMPLETED"); // preserved across two rounds of replanning.
    expect(final?.lastError).toBeTruthy();
  });
});

describe("step-level approval gate: destructive-action protection", () => {
  it("pauses for approval, and a denial fails the task without ever attempting to replan around it", async () => {
    const task = await createTask(plan([step({ description: "Type a sensitive message.", requiresApproval: true, actionKind: "TYPE_TEXT", actionParameters: { text: "hello" } })]));

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["PAUSED", "COMPLETED", "FAILED"]);

    let current = await taskService.getTask(task.id);
    expect(current?.status).toBe("PAUSED");
    expect(current?.steps[0].status).toBe("AWAITING_APPROVAL");
    expect(current?.pendingApprovalCount).toBe(1);

    const approval = current!.approvalRequests[0];
    await prisma.approvalRequest.update({ where: { id: approval.id }, data: { status: "DENIED", resolvedAt: new Date() } });

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    current = await taskService.getTask(task.id);
    expect(current?.status).toBe("FAILED");
    expect(current?.lastError).toMatch(/denied approval/);
    expect(replanEngine.runReplanTurn).not.toHaveBeenCalled();
  });

  it("every step of a sensitive task requires approval regardless of what the plan proposed", async () => {
    const task = await createTask(
      plan([step({ description: "Launch Notepad.", requiresApproval: false, actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } })]),
      { sensitive: true },
    );
    expect(task.steps[0].requiresApproval).toBe(true);
    expect(task.pendingApprovalCount).toBe(1);
  });
});

describe("completion intelligence: never COMPLETED merely because actions were issued", () => {
  it("reports COMPLETED and fullyVerified=true only once an on-screen check actually passed", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "update.txt - Notepad";
    const task = await createTask(plan([step({ description: "Save the file.", actionKind: "SAVE_FILE_AS", actionParameters: { fileName: "update.txt", location: "Desktop" } })]));

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(final?.fullyVerified).toBe(true);
    expect(final?.completionSummary).toMatch(/independently verified/);
  });

  it("never reports COMPLETED when the save could not be verified on screen", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Untitled - Notepad"; // doesn't mention the saved file name.
    const task = await createTask(plan([step({ description: "Save the file.", actionKind: "SAVE_FILE_AS", actionParameters: { fileName: "update.txt", location: "Desktop" } })]));

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.fullyVerified).toBe(false);
    expect(final?.lastError).toMatch(/could not verify/);
  });
});

describe("task context & isolation", () => {
  it("keeps two tasks' execution state fully independent", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    const taskA = await createTask(plan([step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } })]));
    const taskB = await createTask(plan([step({ description: "Do something else later." })]));

    await orchestrator.runTask(taskA.id);
    await waitForTaskStatus(taskService.getTask, taskA.id, ["COMPLETED", "FAILED"]);

    const cancelledB = await orchestrator.cancelTask(taskB.id);
    expect(cancelledB.status).toBe("CANCELLED");

    const finalA = await taskService.getTask(taskA.id);
    expect(finalA?.status).toBe("COMPLETED");
    expect(finalA?.steps[0].status).toBe("COMPLETED");
  });

  it("an idle (PENDING) task cancels immediately without ever running", async () => {
    const task = await createTask(plan([step({ description: "Never runs.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } })]));
    const cancelled = await orchestrator.cancelTask(task.id);
    expect(cancelled.status).toBe("CANCELLED");
    expect(fakeAgentManager.submitAction).not.toHaveBeenCalled();
  });
});
