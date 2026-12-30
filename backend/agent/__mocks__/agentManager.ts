import { vi } from "vitest";
import { prisma } from "../../db/client";
import * as screenCaptureService from "../../services/screenCaptureService";
import type { AgentActionType } from "../../../shared/types/agentActions";
import type { AgentAction } from "../../../shared/types/models";

/**
 * A manual Vitest mock (vitest's `__mocks__` convention) for
 * backend/agent/agentManager.ts — the ONE module every backend
 * integration test in this sprint replaces, because it's the sole
 * boundary to a real Windows OS process that cannot run on the Linux
 * sandbox these tests execute in (see test/README.md). Everything this
 * module is a stand-in for — task orchestration, the approval system,
 * screen-capture bookkeeping, the database — is real code running
 * against a real (temporary) SQLite database; only "what the Windows
 * Agent actually does on a real desktop" is faked here, deterministically
 * and configurably, via `__scenario`.
 *
 * Every action this fake "submits" settles synchronously and
 * immediately — there is no asynchronous agent process to wait on — so
 * `waitForActionSettlement` just looks the result back up. Nothing here
 * ever returns `AWAITING_APPROVAL`: the agent-action-level approval tier
 * (sensitive typed text, consequential vision clicks) is a different,
 * already-covered Sprint 7 concern this sprint's tests don't re-exercise;
 * these tests instead focus on the TASK-STEP-level approval gate, which
 * `taskOrchestratorService.ts` checks directly against the database and
 * never through this module at all.
 */

let actionCounter = 0;
const settledActions = new Map<string, AgentAction>();
/** A real, lazily-created AgentSession row — created on demand so every fake action can satisfy AgentAction's real foreign key (and, for screen captures, so ScreenCapture.agentActionId can point at a real row too) without every test having to set one up itself. */
let fakeSessionId: string | null = null;

export interface FakeAgentScenario {
  /** The currently "focused" window title `app.getActiveWindow` and every screen capture report — tests mutate this to simulate the desktop changing. */
  activeWindowTitle: string | null;
  /** appIds whose `app.launch` submission itself fails outright (e.g. "not installed"). */
  launchFailsFor: Set<string>;
  /** appIds `app.isRunning` reports as NOT running even after a "successful" launch — simulates "launched but never actually came up." */
  neverConfirmsRunningFor: Set<string>;
}

export const __scenario: FakeAgentScenario = {
  activeWindowTitle: null,
  launchFailsFor: new Set(),
  neverConfirmsRunningFor: new Set(),
};

/** Resets both the scenario and the settled-action history — call from `beforeEach` so tests never leak state into each other. */
export function __reset(): void {
  __scenario.activeWindowTitle = null;
  __scenario.launchFailsFor = new Set();
  __scenario.neverConfirmsRunningFor = new Set();
  settledActions.clear();
  fakeSessionId = null;
  submitAction.mockClear();
  waitForActionSettlement.mockClear();
  decideApproval.mockClear();
}

async function ensureFakeSession(): Promise<string> {
  if (fakeSessionId) return fakeSessionId;
  const session = await prisma.agentSession.create({ data: { status: "ACTIVE" } });
  fakeSessionId = session.id;
  return fakeSessionId;
}

/** Creates the real `AgentAction` row every submitted action gets in production (see agentManager.ts's own module doc comment) — required so a screen capture's `agentActionId` foreign key is always valid, and a reasonable property to keep even where nothing else in these tests reads the row back. */
async function nextActionId(actionType: AgentActionType, parameters: Record<string, unknown>): Promise<string> {
  actionCounter += 1;
  const id = `fake-action-${actionCounter}`;
  const sessionId = await ensureFakeSession();
  await prisma.agentAction.create({
    data: { id, sessionId, type: actionType, parameters: parameters as object, permissionLevel: "LOW", requiresApproval: false, status: "PENDING" },
  });
  return id;
}

function nowIso(): string {
  return new Date().toISOString();
}

function record(action: AgentAction): AgentAction {
  settledActions.set(action.id, action);
  return action;
}

function baseAction(id: string, type: AgentActionType): Omit<AgentAction, "status" | "result" | "errorCode" | "errorMessage"> {
  return {
    id,
    sessionId: "fake-session",
    type,
    parameters: {},
    permissionLevel: "LOW",
    requiresApproval: false,
    approvalRequestId: null,
    screenshotPath: null,
    submittedAt: nowIso(),
    startedAt: nowIso(),
    completedAt: nowIso(),
  };
}

function succeeded(id: string, type: AgentActionType, result: unknown): AgentAction {
  return record({ ...baseAction(id, type), status: "SUCCEEDED", result, errorCode: null, errorMessage: null });
}

function failed(id: string, type: AgentActionType, message: string): AgentAction {
  return record({ ...baseAction(id, type), status: "FAILED", result: null, errorCode: "FAKE_FAILURE", errorMessage: message });
}

async function submitActionImpl(
  actionType: AgentActionType,
  parameters: Record<string, unknown>,
  _context: { targetLabel?: string | null } = {},
): Promise<AgentAction> {
  const id = await nextActionId(actionType, parameters);

  switch (actionType) {
    case "app.launch": {
      const appId = typeof parameters.appId === "string" ? parameters.appId : "";
      if (__scenario.launchFailsFor.has(appId)) {
        return failed(id, actionType, `"${appId}" could not be launched — it does not appear to be installed.`);
      }
      return succeeded(id, actionType, { launched: true, appId });
    }
    case "app.isRunning": {
      const appId = typeof parameters.appId === "string" ? parameters.appId : "";
      const isRunning = !__scenario.neverConfirmsRunningFor.has(appId);
      return succeeded(id, actionType, { isRunning, appId });
    }
    case "app.getActiveWindow":
      return succeeded(id, actionType, { title: __scenario.activeWindowTitle });
    case "screen.captureActiveWindow":
    case "screen.captureScreenshot": {
      const capturedAt = nowIso();
      await screenCaptureService.recordCapture({
        agentActionId: id,
        captureType: actionType === "screen.captureActiveWindow" ? "ACTIVE_WINDOW" : "FULL_SCREEN",
        imagePath: "/tmp/nexus-fake-capture.png",
        capturedAt,
        activeWindowTitle: __scenario.activeWindowTitle,
        activeWindowRegion: __scenario.activeWindowTitle ? { left: 0, top: 0, width: 800, height: 600 } : null,
      });
      return succeeded(id, actionType, { capturedAt, path: "/tmp/nexus-fake-capture.png" });
    }
    case "input.typeText":
      return succeeded(id, actionType, { charactersTyped: typeof parameters.text === "string" ? parameters.text.length : 0 });
    case "input.sendShortcut":
      return succeeded(id, actionType, { shortcut: parameters.shortcut });
    default:
      return succeeded(id, actionType, {});
  }
}

async function waitForActionSettlementImpl(actionId: string, _timeoutMs = 20_000): Promise<AgentAction | null> {
  return settledActions.get(actionId) ?? null;
}

async function decideApprovalImpl(): Promise<never> {
  throw new Error(
    "The fake agentManager's decideApproval() was called, but no Sprint 8 orchestrator test exercises the agent-action-level approval tier — only the task-step-level gate (checked directly against the database). If a new test needs this, implement it here deliberately rather than relying on this stub.",
  );
}

// Exported as vi.fn()-wrapped spies (rather than plain functions) so a
// test can assert on call counts/arguments — e.g. "cancelling a PENDING
// task never submits anything" — the same way any other mocked module's
// functions would behave.
export const submitAction = vi.fn(submitActionImpl);
export const waitForActionSettlement = vi.fn(waitForActionSettlementImpl);
export const decideApproval = vi.fn(decideApprovalImpl);
