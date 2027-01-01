import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, waitForTaskStatus } from "../../test/dbTestUtil";
import type { StructuredPlan, StructuredPlanStep } from "../ai/schema";

/**
 * Sprint 9 integration tests for multi-application workflow
 * intelligence: application-context switching, cross-application
 * information transfer (the real fake clipboard), workflow
 * stages/dependencies, interruption/resumption, and application
 * failure/replanning. Sibling of taskOrchestratorService.test.ts (Sprint
 * 8) — same real-database/faked-agent-boundary approach; see that file's
 * and test/README.md's doc comments for what's real versus faked here.
 *
 * Scenario coverage (per the Sprint 9 brief's "real-world workflow
 * scenarios"):
 *  A. Document workflow — launch -> type -> save -> verify.
 *  B. File management workflow — list -> move -> verify directory.
 *  C. Cross-application workflow — capture clipboard in one app,
 *     reference it with {{key}} while "typing" in another.
 *  D. Interrupted workflow — a mid-workflow approval requirement, then
 *     resuming without repeating completed stages.
 *  E. Application failure — a required app can never be activated,
 *     adaptive recovery (forced-eligible replan) kicks in.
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

async function createTask(plan: StructuredPlan, options: { sensitive?: boolean } = {}) {
  const conversation = await prisma.conversation.create({ data: {} });
  return taskService.createTaskFromPlan({
    conversationId: conversation.id,
    instruction: "test instruction",
    sensitive: options.sensitive ?? false,
    plan,
  });
}

function step(
  partial: Partial<StructuredPlanStep> & Pick<StructuredPlanStep, "description">,
): StructuredPlanStep {
  return {
    requiresApproval: false,
    actionKind: null,
    actionParameters: null,
    alternativeActionKind: null,
    alternativeActionParameters: null,
    expectedOutcome: null,
    stage: null,
    requiredApp: null,
    ...partial,
  };
}

function plan(steps: StructuredPlanStep[], overrides: Partial<StructuredPlan> = {}): StructuredPlan {
  return {
    title: "Test workflow",
    objective: "Test objective",
    steps,
    requiredResources: [],
    risks: [],
    completionCriteria: "n/a",
    assumptions: [],
    deliverables: [],
    ...overrides,
  };
}

describe("Scenario A: document workflow (launch -> type -> save -> verify)", () => {
  it("coordinates Notepad end to end as one task with grouped stages", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "update.txt - Notepad";
    const task = await createTask(
      plan(
        [
          step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" }, stage: "Write" }),
          step({ description: "Type the update.", actionKind: "TYPE_TEXT", actionParameters: { text: "Weekly update" }, stage: "Write", requiredApp: "notepad" }),
          step({ description: "Save as update.txt.", actionKind: "SAVE_FILE_AS", actionParameters: { fileName: "update.txt", location: "Desktop" }, stage: "Save" }),
        ],
        { deliverables: ["update.txt saved to Desktop"] },
      ),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(final?.fullyVerified).toBe(true);
    expect(final?.deliverables).toEqual(["update.txt saved to Desktop"]);
    expect(final?.steps.every((s) => s.status === "COMPLETED")).toBe(true);
    // Single coordinated task, not several disconnected ones.
    expect(final?.stepCount).toBe(3);
  });
});

describe("Scenario B: file management workflow (list -> move -> verify directory)", () => {
  it("organizes files and verifies the resulting structure deterministically", async () => {
    fakeAgentManager.__scenario.directoryEntries.set("", [{ name: "report.pdf", type: "file" }]);
    fakeAgentManager.__scenario.directoryEntries.set("Documents", []);

    const task = await createTask(
      plan([
        step({ description: "See what's in the root.", actionKind: "LIST_DIRECTORY", actionParameters: {}, stage: "Survey" }),
        step({ description: "Move report.pdf into Documents.", actionKind: "MOVE_FILE", actionParameters: { from: "report.pdf", to: "Documents/report.pdf" }, stage: "Organize" }),
        step({ description: "Confirm it landed in Documents.", actionKind: "VERIFY_DIRECTORY_CONTAINS", actionParameters: { path: "Documents", expectedEntryName: "report.pdf" }, stage: "Organize" }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(fakeAgentManager.__scenario.directoryEntries.get("")).toEqual([]);
    expect(fakeAgentManager.__scenario.directoryEntries.get("Documents")).toEqual([{ name: "report.pdf", type: "file" }]);
  });

  it("fails (does not fabricate success) when the file to move was never actually there", async () => {
    const task = await createTask(
      plan([step({ description: "Move a file that doesn't exist.", actionKind: "MOVE_FILE", actionParameters: { from: "missing.pdf", to: "Documents/missing.pdf" } })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.steps[0].lastError).toMatch(/does not appear to exist/);
  });
});

describe("Scenario C: cross-application information transfer", () => {
  it("captures the real clipboard in one app and substitutes it while acting in another", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Source Document - Notepad";
    fakeAgentManager.__scenario.clipboardText = "Total: $4,200";

    const task = await createTask(
      plan([
        step({ description: "Copy the total from the source document.", actionKind: "CAPTURE_CLIPBOARD", actionParameters: { captureKey: "total" }, stage: "Extract" }),
        step({ description: "Switch to the report.", actionKind: "ACTIVATE_APP", actionParameters: { appId: "calculator" }, stage: "Report" }),
        step({
          description: "Type the extracted total into the report.",
          actionKind: "TYPE_TEXT",
          actionParameters: { text: "Grand total: {{total}}" },
          stage: "Report",
        }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    // Only the key NAME ever reaches the task DTO, never the captured value.
    expect(final?.capturedDataKeys).toEqual(["total"]);
    // The real value was genuinely substituted server-side before typing.
    const capturedData = await taskService.getCapturedData(task.id);
    expect(capturedData.total).toBe("Total: $4,200");
  });

  it("never fabricates a value for a key that was never captured — fails closed instead", async () => {
    const task = await createTask(
      plan([step({ description: "Type a value nobody captured.", actionKind: "TYPE_TEXT", actionParameters: { text: "Grand total: {{total}}" } })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.steps[0].lastError).toMatch(/never captured/);
  });

  it("fails cleanly when the clipboard is empty rather than capturing a blank value", async () => {
    fakeAgentManager.__scenario.clipboardText = "";
    const task = await createTask(
      plan([step({ description: "Capture an empty clipboard.", actionKind: "CAPTURE_CLIPBOARD", actionParameters: { captureKey: "total" } })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.steps[0].lastError).toMatch(/clipboard is empty/);
  });
});

describe("Scenario D: interrupted workflow — approval, then resume without repeating completed stages", () => {
  it("pauses mid-workflow for approval, then resumes and finishes without re-running earlier stages", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    const task = await createTask(
      plan([
        step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" }, stage: "Setup" }),
        step({ description: "Type sensitive content.", requiresApproval: true, actionKind: "TYPE_TEXT", actionParameters: { text: "hello" }, stage: "Compose" }),
        step({ description: "Save the file.", actionKind: "SAVE_FILE_AS", actionParameters: { fileName: "note.txt", location: "Desktop" }, stage: "Save" }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["PAUSED", "COMPLETED", "FAILED"]);

    let current = await taskService.getTask(task.id);
    expect(current?.status).toBe("PAUSED");
    expect(current?.steps[0].status).toBe("COMPLETED"); // Setup stage already done, never re-run.
    expect(current?.steps[1].status).toBe("AWAITING_APPROVAL");

    const approval = current!.approvalRequests[0];
    fakeAgentManager.__scenario.activeWindowTitle = "note.txt - Notepad";
    await prisma.approvalRequest.update({ where: { id: approval.id }, data: { status: "APPROVED", resolvedAt: new Date() } });

    // Mirrors resumeAfterApprovalDecision's real resume trigger — call runTask again the same way a dashboard "Resume" click or the approval-decide IPC path does.
    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    current = await taskService.getTask(task.id);
    expect(current?.status).toBe("COMPLETED");
    // The Setup step's completion timestamp/record is untouched — never re-attempted.
    expect(current?.steps[0].attemptCount).toBe(1);
    expect(current?.steps[1].status).toBe("COMPLETED");
    expect(current?.steps[2].status).toBe("COMPLETED");
  });
});

describe("Scenario E: application failure — required app can't be activated, adaptive recovery decides", () => {
  it("detects the context-switch failure and replans (force-eligible) around it, preserving the completed stage", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    fakeAgentManager.__scenario.activateWindowFailsFor = new Set(["calculator"]);
    fakeAgentManager.__scenario.launchFailsFor = new Set(["calculator"]);

    vi.mocked(replanEngine.runReplanTurn).mockResolvedValueOnce({
      rationale: "Calculator is unavailable; continue in Notepad instead.",
      steps: [step({ description: "Type the total directly in Notepad instead.", actionKind: "TYPE_TEXT", actionParameters: { text: "42 (computed manually)" } })],
    });

    const task = await createTask(
      plan([
        step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" }, stage: "Setup" }),
        step({ description: "Type a number into the calculator.", actionKind: "TYPE_TEXT", actionParameters: { text: "42" }, stage: "Compute", requiredApp: "calculator" }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(final?.replanCount).toBe(1);
    expect(final?.steps[0].status).toBe("COMPLETED"); // Setup stage preserved, untouched by the failure later.
    const superseded = final!.steps.find((s) => s.status === "SKIPPED");
    expect(superseded?.lastError).toMatch(/Superseded by adaptive recovery/);
    const replacement = final!.steps.find((s) => s.isReplanned);
    expect(replacement?.status).toBe("COMPLETED");
  });

  it("fails the task (never silently drops the requirement) when no safe alternative is available", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    fakeAgentManager.__scenario.activateWindowFailsFor = new Set(["calculator"]);
    fakeAgentManager.__scenario.launchFailsFor = new Set(["calculator"]);
    vi.mocked(replanEngine.runReplanTurn).mockResolvedValueOnce({ rationale: "No safe alternative exists.", steps: [] });

    const task = await createTask(
      plan([step({ description: "Type into the calculator.", actionKind: "TYPE_TEXT", actionParameters: { text: "42" }, requiredApp: "calculator" })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.lastError).toMatch(/calculator|Calculator/);
  });
});

describe("application context management: ACTIVATE_APP and requiredApp switching", () => {
  it("does nothing when the required app is already the active window", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    const task = await createTask(
      plan([step({ description: "Type while Notepad is already focused.", actionKind: "TYPE_TEXT", actionParameters: { text: "hi" }, requiredApp: "notepad" })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    expect(fakeAgentManager.submitAction).not.toHaveBeenCalledWith("app.activateWindow", expect.anything(), expect.anything());
    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
  });

  it("brings an already-running required app forward via ACTIVATE_APP rather than relaunching it", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "Notepad";
    const task = await createTask(
      plan([step({ description: "Switch to Calculator.", actionKind: "ACTIVATE_APP", actionParameters: { appId: "calculator" } })]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("COMPLETED");
    expect(fakeAgentManager.submitAction).toHaveBeenCalledWith("app.activateWindow", { titleHint: "Calculator" }, expect.anything());
    expect(fakeAgentManager.submitAction).not.toHaveBeenCalledWith("app.launch", expect.anything(), expect.anything());
  });

  it("never invalidates a previously-verified stage when a LATER stage fails outright", async () => {
    fakeAgentManager.__scenario.activeWindowTitle = "update.txt - Notepad";
    const task = await createTask(
      plan([
        step({ description: "Save the file.", actionKind: "SAVE_FILE_AS", actionParameters: { fileName: "update.txt", location: "Desktop" }, stage: "Save" }),
        step({
          description: "Move a file that was never there.",
          actionKind: "MOVE_FILE",
          actionParameters: { from: "nonexistent.txt", to: "Documents/nonexistent.txt" },
          stage: "Organize",
        }),
      ]),
    );

    await orchestrator.runTask(task.id);
    await waitForTaskStatus(taskService.getTask, task.id, ["COMPLETED", "FAILED"]);

    const final = await taskService.getTask(task.id);
    expect(final?.status).toBe("FAILED");
    expect(final?.steps[0].status).toBe("COMPLETED"); // the Save stage's verified result is untouched.
  });
});

describe("approval enforcement is preserved across application contexts", () => {
  it("every step of a sensitive multi-app workflow requires approval regardless of which app is active", async () => {
    const task = await createTask(
      plan([
        step({ description: "Launch Notepad.", actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" }, requiresApproval: false }),
        step({ description: "Move a file.", actionKind: "MOVE_FILE", actionParameters: { from: "a.txt", to: "b.txt" }, requiresApproval: false, requiredApp: "explorer" }),
      ]),
      { sensitive: true },
    );
    expect(task.steps.every((s) => s.requiresApproval)).toBe(true);
    expect(task.pendingApprovalCount).toBe(2);
  });
});
