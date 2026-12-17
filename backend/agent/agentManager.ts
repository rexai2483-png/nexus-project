import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as activityService from "../services/activityService";
import * as agentActionService from "../services/agentActionService";
import * as approvalService from "../services/approvalService";
import * as screenCaptureService from "../services/screenCaptureService";
import {
  AGENT_ACTION_CATALOG,
  requiresApprovalForInvocation,
  SENSITIVE_TARGET_LABEL_PATTERN,
  type AgentActionType,
} from "../../shared/types/agentActions";
import type { AgentActionResult, AgentRuntimeStatus } from "../../shared/types/agentProtocol";
import type {
  AgentAction,
  AgentConnectionState,
  AgentSessionStatus,
  AgentStatusSnapshot,
  ApprovalRequest,
} from "../../shared/types/models";
import type { BoundingBox, ScreenCaptureType } from "../../shared/types/screenVision";
import { AgentClient, type AgentClientEvents } from "./agentClient";

const SCREEN_CAPTURE_ACTION_TYPES: ReadonlySet<string> = new Set([
  "screen.captureScreenshot",
  "screen.captureActiveWindow",
]);

/** Parses the `activeWindow` field every screen capture action's result carries, if present and well-formed. */
function parseActiveWindow(data: Record<string, unknown>): { title: string; region: BoundingBox } | null {
  const activeWindow = data.activeWindow as Record<string, unknown> | null | undefined;
  if (!activeWindow || typeof activeWindow.title !== "string") return null;
  const region = activeWindow.region as Record<string, unknown> | undefined;
  if (
    !region ||
    typeof region.left !== "number" ||
    typeof region.top !== "number" ||
    typeof region.width !== "number" ||
    typeof region.height !== "number"
  ) {
    return null;
  }
  return { title: activeWindow.title, region: { left: region.left, top: region.top, width: region.width, height: region.height } };
}

/**
 * The single owner of the Windows Agent's lifecycle: spawning/connecting
 * the process (via AgentClient), gating every submitted action through
 * the approval system, and keeping the database in sync with what
 * actually happened. electron/ipc/handlers.ts is the only caller — the
 * renderer never talks to the agent directly.
 *
 * Module-level state is intentional: there is exactly one Windows Agent
 * per running NEXUS instance, the same way there is exactly one Prisma
 * client (backend/db/client.ts).
 */

let client: AgentClient | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

let currentSessionId: string | null = null;
let currentSessionStatus: AgentSessionStatus | null = null;
let currentSessionStartedAt: string | null = null;
let lastHeartbeatAt: string | null = null;
let lastRuntimeStatus: AgentRuntimeStatus | null = null;
let runtimeHalted = false;
/** True once stop/emergencyStop has been requested — distinguishes an
 * expected disconnect (don't try to reconnect) from a real failure. */
let stopRequested = false;
/** The most recently observed active-window title, used only to decide
 * whether a new typeText/sendShortcut submission needs approval. */
let lastKnownActiveWindowTitle: string | null = null;

const activeActionIds = new Set<string>();
const pendingApprovalActions = new Map<
  string,
  { actionType: AgentActionType; parameters: Record<string, unknown> }
>();

/**
 * Emits `settled:<actionId>` exactly once, with the final `AgentAction`
 * DTO, the moment an action reaches a terminal status (SUCCEEDED, FAILED,
 * CANCELLED, or REJECTED). Internal to this module — the only consumer is
 * `waitForActionSettlement()` below, which
 * backend/services/visionInteractionService.ts uses to run its
 * observe-act-verify loop one step at a time without polling. This does
 * NOT change when or whether an action executes — it only lets other
 * backend code learn about an outcome that already happened through the
 * exact same approval/dispatch path every other action goes through.
 */
const actionSettlementEvents = new EventEmitter();

function isTerminalActionStatus(status: AgentAction["status"]): boolean {
  return status === "SUCCEEDED" || status === "FAILED" || status === "CANCELLED" || status === "REJECTED";
}

function emitSettled(actionId: string, action: AgentAction): void {
  if (isTerminalActionStatus(action.status)) {
    actionSettlementEvents.emit(`settled:${actionId}`, action);
  }
}

/**
 * Resolves once the given action reaches a terminal status, or `null` if
 * it doesn't within `timeoutMs` (the caller decides what "taking too
 * long" means for its own purposes — this never rejects). Does NOT wait
 * for an AWAITING_APPROVAL action to actually be approved — callers that
 * care should check the returned/current status themselves and treat
 * "still awaiting approval" as its own outcome rather than blocking
 * indefinitely on a human decision.
 */
export function waitForActionSettlement(actionId: string, timeoutMs = 20_000): Promise<AgentAction | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const onSettled = (action: AgentAction) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(action);
    };
    actionSettlementEvents.once(`settled:${actionId}`, onSettled);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      actionSettlementEvents.removeListener(`settled:${actionId}`, onSettled);
      resolve(null);
    }, timeoutMs);
    // Defends against the (practically impossible, single-threaded-JS)
    // race where the action already settled before this function's
    // listener was attached.
    void agentActionService.getAgentAction(actionId).then((current) => {
      if (current && isTerminalActionStatus(current.status)) onSettled(current);
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clearHeartbeatTimer(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function describeApprovalRequest(
  actionType: AgentActionType,
  parameters: Record<string, unknown>,
  targetLabel?: string | null,
): string {
  const isSensitiveTarget = typeof targetLabel === "string" && SENSITIVE_TARGET_LABEL_PATTERN.test(targetLabel);

  switch (actionType) {
    case "input.click":
      // Only vision-guided clicks on a sensitive-looking target require
      // approval at all (see requiresApprovalForInvocation) — a plain
      // coordinate click never reaches this branch otherwise.
      return `Click the element labeled "${targetLabel}". This looks like a consequential action (e.g. sending, submitting, deleting, or paying), so it needs your approval.`;
    case "input.typeText": {
      const text = typeof parameters.text === "string" ? parameters.text : "";
      const target = lastKnownActiveWindowTitle ? ` into "${lastKnownActiveWindowTitle}"` : "";
      return isSensitiveTarget
        ? `Type ${text.length} character(s) into the element labeled "${targetLabel}". This looks like a consequential submission, so it needs your approval.`
        : `Type ${text.length} character(s)${target}. The active window looks like a communication app, so this needs your approval.`;
    }
    case "input.sendShortcut": {
      const target = lastKnownActiveWindowTitle ? ` in "${lastKnownActiveWindowTitle}"` : "";
      return isSensitiveTarget
        ? `Send the "${String(parameters.shortcut)}" key to the element labeled "${targetLabel}". This looks like a consequential action, so it needs your approval.`
        : `Send the "${String(parameters.shortcut)}" shortcut${target}. The active window looks like a communication app, so this needs your approval.`;
    }
    case "fs.createFile":
      return `Overwrite the existing file at "${String(parameters.path)}". This replaces its contents and cannot be undone automatically.`;
    default:
      return `Run "${AGENT_ACTION_CATALOG[actionType].label}" with the submitted parameters.`;
  }
}

async function handleActionResult(actionId: string, result: AgentActionResult): Promise<void> {
  activeActionIds.delete(actionId);
  const action = await agentActionService.getAgentAction(actionId);
  if (!action) return;

  if (result.ok) {
    const data = result.data as Record<string, unknown> | null;
    const isScreenCapture = SCREEN_CAPTURE_ACTION_TYPES.has(action.type);
    const screenshotPath = isScreenCapture && data && typeof data.path === "string" ? data.path : null;
    await agentActionService.completeAgentAction(actionId, { ok: true, result: result.data, screenshotPath });

    if (action.type === "app.getActiveWindow" && data && typeof data.title === "string") {
      lastKnownActiveWindowTitle = data.title;
    }

    if (screenshotPath && data && typeof data.capturedAt === "string") {
      const activeWindow = parseActiveWindow(data);
      if (activeWindow) lastKnownActiveWindowTitle = activeWindow.title;
      // Every ScreenCapture row traces back to exactly one explicit,
      // already-approved AgentAction — this is the only call site, so
      // there is no path to a silent/background capture.
      await screenCaptureService.recordCapture({
        agentActionId: actionId,
        captureType: action.type as ScreenCaptureType,
        imagePath: screenshotPath,
        capturedAt: data.capturedAt,
        activeWindowTitle: activeWindow?.title ?? null,
        activeWindowRegion: activeWindow?.region ?? null,
      });
    }

    await activityService.recordSystemEvent({
      type: "INFO",
      source: "AGENT",
      message: `Action "${action.type}" completed successfully.`,
    });
  } else {
    await agentActionService.completeAgentAction(actionId, {
      ok: false,
      errorCode: result.errorCode,
      errorMessage: result.message,
    });
    await activityService.recordSystemEvent({
      type: result.errorCode === "CANCELLED" ? "WARNING" : "ERROR",
      source: "AGENT",
      message: `Action "${action.type}" failed: ${result.message}`,
    });
  }

  const finalAction = await agentActionService.getAgentAction(actionId);
  if (finalAction) emitSettled(actionId, finalAction);
}

async function handleAgentStopped(
  completedActionIds: string[],
  interruptedActionIds: string[],
  stoppedAt: string,
): Promise<void> {
  runtimeHalted = true;
  currentSessionStatus = "HALTED";

  for (const id of interruptedActionIds) {
    await agentActionService.markActionCancelled(id).catch(() => undefined);
    // Lets anything in-flight waiting on this exact action (e.g. a vision
    // interaction's observe-act-verify loop) learn about the emergency
    // STOP immediately instead of idling until its own timeout elapses.
    const cancelled = await agentActionService.getAgentAction(id).catch(() => null);
    if (cancelled) emitSettled(id, cancelled);
  }
  if (currentSessionId) {
    await agentActionService.markSessionHalted(currentSessionId).catch(() => undefined);
  }

  await activityService.recordSystemEvent({
    type: "SECURITY",
    source: "AGENT",
    message: `Windows Agent stopped at ${stoppedAt}. ${completedActionIds.length} action(s) completed, ${interruptedActionIds.length} interrupted.`,
  });
  clearHeartbeatTimer();
}

async function handleUnexpectedDisconnect(): Promise<void> {
  await activityService.recordSystemEvent({
    type: "WARNING",
    source: "AGENT",
    message: "Windows Agent connection dropped unexpectedly. Attempting to reconnect…",
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await sleep(1000 * attempt);
    // Re-check after the sleep: onProcessExit (a concurrent event) may
    // have already nulled out `client` while we were waiting.
    if (!client || !client.processAlive) break;
    try {
      await client.reconnect();
      await activityService.recordSystemEvent({
        type: "INFO",
        source: "AGENT",
        message: "Windows Agent reconnected successfully.",
      });
      return;
    } catch {
      // try again
    }
  }

  await activityService.recordSystemEvent({
    type: "ERROR",
    source: "AGENT",
    message: "Windows Agent could not be reconnected. Start a new session to continue.",
  });
  clearHeartbeatTimer();
  client = null;
  if (currentSessionId) {
    currentSessionStatus = "ENDED";
    await agentActionService.markSessionEnded(currentSessionId).catch(() => undefined);
  }
}

function buildClientEvents(): AgentClientEvents {
  return {
    onAuthenticated: () => {
      void activityService.recordSystemEvent({
        type: "INFO",
        source: "AGENT",
        message: "Windows Agent authenticated the local IPC connection.",
      });
    },
    onHeartbeat: (status) => {
      lastRuntimeStatus = status;
      lastHeartbeatAt = new Date().toISOString();
      runtimeHalted = status.haltedUntilRestart;
      if (currentSessionId) {
        void agentActionService.markSessionHeartbeat(currentSessionId);
      }
    },
    onActionStarted: (actionId) => {
      activeActionIds.add(actionId);
      void agentActionService.markActionRunning(actionId);
    },
    onActionResult: (actionId, result) => {
      void handleActionResult(actionId, result);
    },
    onStopped: (completedActionIds, interruptedActionIds, stoppedAt) => {
      void handleAgentStopped(completedActionIds, interruptedActionIds, stoppedAt);
    },
    onFatal: (message) => {
      void activityService.recordSystemEvent({
        type: "ERROR",
        source: "AGENT",
        message: `Windows Agent reported a fatal error: ${message}`,
      });
    },
    onSocketDisconnected: () => {
      if (stopRequested || runtimeHalted) return;
      void handleUnexpectedDisconnect();
    },
    onProcessExit: (code) => {
      clearHeartbeatTimer();
      const wasStoppedCleanly = runtimeHalted;
      client = null;
      void activityService.recordSystemEvent({
        type: wasStoppedCleanly ? "INFO" : "WARNING",
        source: "AGENT",
        message: wasStoppedCleanly
          ? `Windows Agent process exited after stopping (code ${code ?? "unknown"}).`
          : `Windows Agent process exited unexpectedly (code ${code ?? "unknown"}).`,
      });
      if (!wasStoppedCleanly && currentSessionId) {
        currentSessionStatus = "ENDED";
        void agentActionService.markSessionEnded(currentSessionId);
      }
    },
  };
}

export async function getAgentStatus(): Promise<AgentStatusSnapshot> {
  let connectionState: AgentConnectionState = "DISCONNECTED";
  if (client?.isConnected) connectionState = "CONNECTED";
  else if (client?.processAlive) connectionState = "CONNECTING";

  return {
    connectionState,
    sessionId: currentSessionId,
    sessionStatus: currentSessionStatus,
    startedAt: currentSessionStartedAt,
    lastHeartbeatAt,
    haltedUntilRestart: runtimeHalted,
    activeActionCount: activeActionIds.size,
    platform: lastRuntimeStatus?.platform ?? null,
  };
}

/** Starts a brand-new agent process + session. Idempotent while already connected. */
export async function startAgentSession(): Promise<AgentStatusSnapshot> {
  if (client?.isConnected && !runtimeHalted) {
    return getAgentStatus();
  }

  stopRequested = false;
  runtimeHalted = false;
  lastKnownActiveWindowTitle = null;
  lastRuntimeStatus = null;
  lastHeartbeatAt = null;
  activeActionIds.clear();
  pendingApprovalActions.clear();

  const newClient = new AgentClient(buildClientEvents());
  await newClient.start();
  client = newClient;

  const session = await agentActionService.createAgentSession(newClient.sessionId);
  currentSessionId = session.id;
  currentSessionStatus = session.status;
  currentSessionStartedAt = session.startedAt;

  heartbeatTimer = setInterval(() => {
    client?.sendHeartbeatPing();
  }, 5000);

  await activityService.recordSystemEvent({
    type: "INFO",
    source: "AGENT",
    message: "Windows Agent session started.",
  });

  return getAgentStatus();
}

/**
 * Waits for the agent OS process to actually exit (onProcessExit nulls
 * out `client`) rather than just for the in-memory `runtimeHalted` flag
 * — the socket can stay technically "connected" for a short window
 * after `agent.stopped` arrives while the process is still shutting
 * down, and a caller must not see a stale CONNECTED status in between.
 */
function waitUntilStoppedOrTimeout(timeoutMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();
    const check = () => {
      if (!client || Date.now() - start > timeoutMs) {
        resolve();
        return;
      }
      setTimeout(check, 100);
    };
    check();
  });
}

/** Routine, user-initiated stop — reachable from the Agent page's session controls. */
export async function stopAgentSession(): Promise<AgentStatusSnapshot> {
  if (!client) return getAgentStatus();
  stopRequested = true;
  client.requestStop();
  await waitUntilStoppedOrTimeout();
  client?.terminate();
  return getAgentStatus();
}

/**
 * Emergency STOP — the same safe-halt mechanism as `stopAgentSession`,
 * but reachable from both the dashboard and the floating assistant, and
 * logged as a SECURITY event regardless of whether any action was
 * actually in flight at the time.
 */
export async function emergencyStop(): Promise<AgentStatusSnapshot> {
  if (!client) {
    throw new Error("The Windows Agent is not running.");
  }
  stopRequested = true;
  client.requestStop();
  await waitUntilStoppedOrTimeout();
  client?.terminate();
  await activityService.recordSystemEvent({
    type: "SECURITY",
    source: "AGENT",
    message: "Emergency STOP activated by the user.",
  });
  return getAgentStatus();
}

function dispatchToAgent(actionId: string, actionType: AgentActionType, parameters: Record<string, unknown>): void {
  client?.submitAction(actionId, actionType, parameters);
}

/**
 * Validates, persists, and (if it doesn't require approval) immediately
 * dispatches one action. This is the single entry point the IPC layer
 * AND the vision-interaction orchestrator (see
 * backend/services/visionInteractionService.ts) use to submit agent work
 * — nothing else can reach `AgentClient`.
 *
 * `context.targetLabel` is only ever set by vision-guided interactions —
 * it's the visible label of the specific detected UI element this
 * invocation is acting on, and it's passed straight through to the same
 * centralized `requiresApprovalForInvocation` approval decision every
 * other action already goes through (see shared/types/agentActions.ts).
 */
export async function submitAction(
  actionType: AgentActionType,
  parameters: Record<string, unknown>,
  context: { targetLabel?: string | null } = {},
): Promise<AgentAction> {
  if (!client?.isConnected) {
    throw new Error("The Windows Agent is not connected. Start the agent before submitting actions.");
  }
  if (runtimeHalted) {
    throw new Error("The Windows Agent is halted after an emergency stop and requires an explicit restart.");
  }
  const definition = AGENT_ACTION_CATALOG[actionType];
  if (!definition) {
    throw new Error(`"${actionType}" is not a registered action type.`);
  }
  if (!currentSessionId) {
    throw new Error("No active agent session.");
  }

  const requiresApproval = requiresApprovalForInvocation(actionType, parameters, {
    activeWindowTitle: lastKnownActiveWindowTitle,
    targetLabel: context.targetLabel ?? null,
  });

  const actionId = randomUUID();
  await agentActionService.createAgentAction({
    id: actionId,
    sessionId: currentSessionId,
    type: actionType,
    parameters,
    permissionLevel: definition.permissionLevel,
    requiresApproval,
    status: requiresApproval ? "AWAITING_APPROVAL" : "PENDING",
  });

  if (requiresApproval) {
    await approvalService.createAgentActionApproval({
      agentActionId: actionId,
      title: `Approve: ${definition.label}`,
      description: describeApprovalRequest(actionType, parameters, context.targetLabel),
    });
    pendingApprovalActions.set(actionId, { actionType, parameters });
    await activityService.recordSystemEvent({
      type: "INFO",
      source: "AGENT",
      message: `Action "${definition.label}" is awaiting approval before it will run.`,
    });
  } else {
    dispatchToAgent(actionId, actionType, parameters);
  }

  const dto = await agentActionService.getAgentAction(actionId);
  if (!dto) throw new Error("Action was created but could not be reloaded.");
  return dto;
}

/** Best-effort cleanup used when the whole NEXUS backend is shutting down — ensures no orphaned agent process survives the app closing. */
export function shutdownAgent(): void {
  clearHeartbeatTimer();
  client?.terminate();
  client = null;
}

export async function cancelAction(actionId: string): Promise<void> {
  if (pendingApprovalActions.has(actionId)) {
    pendingApprovalActions.delete(actionId);
    await agentActionService.markActionCancelled(actionId);
    const cancelled = await agentActionService.getAgentAction(actionId);
    if (cancelled) emitSettled(actionId, cancelled);
    return;
  }
  if (!client) {
    throw new Error("The Windows Agent is not running.");
  }
  // The agent reports the actual cancellation outcome asynchronously via
  // `onActionResult` → `handleActionResult`, which already emits the
  // settlement event once that arrives — nothing extra to do here.
  client.cancelAction(actionId);
}

export async function listRecentActions(limit?: number): Promise<AgentAction[]> {
  return agentActionService.listRecentAgentActions(currentSessionId ?? undefined, limit);
}

/**
 * The single entry point for resolving ANY approval request. Approving
 * one tied to an agent action actually forwards it for execution;
 * denying marks that exact action REJECTED. Approvals never apply to
 * more than the one row they were created for.
 */
export async function decideApproval(
  approvalRequestId: string,
  decision: "APPROVED" | "DENIED",
): Promise<ApprovalRequest> {
  const resolved = await approvalService.decideApproval(approvalRequestId, decision);
  if (!resolved.agentActionId) {
    return resolved;
  }

  const pending = pendingApprovalActions.get(resolved.agentActionId);
  pendingApprovalActions.delete(resolved.agentActionId);

  if (decision === "APPROVED") {
    if (!client?.isConnected || runtimeHalted || !pending) {
      await agentActionService.markActionRejected(
        resolved.agentActionId,
        "Approved, but the Windows Agent is no longer connected to execute it.",
      );
      // Rejected here (not dispatched) — this IS the terminal outcome.
      const rejected = await agentActionService.getAgentAction(resolved.agentActionId);
      if (rejected) emitSettled(resolved.agentActionId, rejected);
    } else {
      // Mark RUNNING *before* dispatch, synchronously with this decision —
      // not when the agent's own "action.started" ack arrives a moment
      // later. Dispatch is a fire-and-forget write to the socket; the ack
      // is a separate round trip to a separate OS process. Without this,
      // a caller that resumes a paused task immediately after approving
      // (taskOrchestratorService.resolvePendingAgentAction, or a quick
      // double-click of Approve-then-Resume on the dashboard) reads the
      // action's status in that gap and still sees AWAITING_APPROVAL,
      // reads that as "still waiting on a human", and re-pauses the task
      // for no reason — the user has to notice and resume a second time
      // even though nothing is actually pending anymore.
      await agentActionService.markActionRunning(resolved.agentActionId);
      dispatchToAgent(resolved.agentActionId, pending.actionType, pending.parameters);
      // Dispatched — the real outcome arrives later via handleActionResult,
      // which emits settlement itself once it does.
    }
    await activityService.recordSystemEvent({
      type: "INFO",
      source: "AGENT",
      message: `Approval granted for action ${resolved.agentActionId}.`,
    });
  } else {
    await agentActionService.markActionRejected(resolved.agentActionId, "The user denied this action.");
    const rejected = await agentActionService.getAgentAction(resolved.agentActionId);
    if (rejected) emitSettled(resolved.agentActionId, rejected);
    await activityService.recordSystemEvent({
      type: "WARNING",
      source: "AGENT",
      message: `Approval denied for action ${resolved.agentActionId}.`,
    });
  }

  return resolved;
}
