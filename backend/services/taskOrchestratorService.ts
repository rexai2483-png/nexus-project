import { prisma } from "../db/client";
import * as agentManager from "../agent/agentManager";
import * as agentActionService from "./agentActionService";
import * as activityService from "./activityService";
import * as screenCaptureService from "./screenCaptureService";
import * as screenVisionService from "./screenVisionService";
import * as visionInteractionService from "./visionInteractionService";
import * as taskService from "./taskService";
import { AGENT_ACTION_CATALOG, type AgentActionType } from "../../shared/types/agentActions";
import type { TaskStepActionKind } from "../../shared/types/taskOrchestration";
import type { AgentAction, ApprovalRequest, TaskDetail, TaskStatus } from "../../shared/types/models";
import type { ScreenCapture } from "../../shared/types/screenVision";
import type { VisionTarget } from "../../shared/types/visionActions";

/**
 * Executes an already-planned Task's steps, in order, through the
 * EXISTING agent/vision machinery — this module invents no new way to
 * reach the Windows Agent. Every underlying effect is either
 * `agentManager.submitAction()` (the same validated, approval-gated
 * entry point the Agent page's quick actions use) or
 * `visionInteractionService.executeVisionAction()` (Sprint 5's
 * observe-act-verify loop). This module only decides WHICH of those to
 * call for a given step, tracks execution state on the Task/TaskStep
 * rows so the dashboard and floating assistant can show real progress,
 * and applies a conservative, documented retry/approval policy on top.
 *
 * A task only ever runs because `runTask()` was called explicitly (from
 * the Tasks page, via IPC) — nothing here starts itself. Once started,
 * steps execute one at a time in the background; the caller gets the
 * task's current state back immediately and the renderer's existing
 * polling (Tasks.tsx / FloatingAssistant.tsx) picks up progress as it
 * happens, the same pattern already used for agent actions.
 */

const MAX_STEP_ATTEMPTS = 3;

/** Action kinds whose entire effect is one single underlying agent
 * action — if THAT action ends up needing approval, the step can be
 * cleanly paused and resumed later once it's decided, because nothing
 * else needs to happen once it settles. */
const GRACEFULLY_PAUSABLE_ACTION_KINDS: ReadonlySet<TaskStepActionKind> = new Set([
  "LAUNCH_APP",
  "TYPE_TEXT",
  "SEND_SHORTCUT",
]);

/** Action kinds safe to retry automatically: nothing they do can be
 * partially/destructively repeated (launching twice just opens another
 * window; re-checking the screen never changes anything). Mirrors the
 * same conservative judgment shared/types/visionActions.ts already
 * applies to moveMouse/scroll. */
const RETRYABLE_ACTION_KINDS: ReadonlySet<TaskStepActionKind> = new Set(["LAUNCH_APP", "VERIFY_SCREEN_CONTAINS"]);

type StepOutcome =
  | { kind: "COMPLETED"; detail: string }
  | { kind: "FAILED"; detail: string; retryable: boolean }
  | { kind: "AWAITING_APPROVAL"; blockingActionId: string };

interface TaskStepRow {
  id: string;
  taskId: string;
  order: number;
  description: string;
  requiresApproval: boolean;
  status: string;
  actionKind: string | null;
  actionParameters: unknown;
  expectedOutcome: string | null;
  attemptCount: number;
  lastError: string | null;
  pendingAgentActionId: string | null;
}

/** Tasks currently being driven by a background loop in THIS process — guards against starting the same task's loop twice concurrently. */
const runningTaskIds = new Set<string>();
/** Tasks a user has asked to stop; checked between steps (cooperative, never aborts an action already in flight — Emergency STOP is the existing mechanism for that). */
const cancelRequestedTaskIds = new Set<string>();

function settlementTimeoutMsFor(actionType: AgentActionType): number {
  const definition = AGENT_ACTION_CATALOG[actionType];
  return (definition?.timeoutMs ?? 10_000) + 5_000;
}

function isAgentUnavailableMessage(message: string | null): boolean {
  if (!message) return false;
  return /not connected|is halted|no active agent session/i.test(message);
}

interface SubmittedOutcome {
  id: string;
  awaitingApproval: boolean;
  succeeded: boolean;
  data: unknown;
  errorMessage: string | null;
}

/** Submits one action through the existing, approval-gated agentManager entry point and waits for it to settle (or for it to start awaiting approval). Never throws — a submission failure becomes a normal failed outcome, same convention as visionInteractionService. */
async function submitAndSettle(
  actionType: AgentActionType,
  parameters: Record<string, unknown>,
  targetLabel?: string | null,
): Promise<SubmittedOutcome> {
  let action: AgentAction;
  try {
    action = await agentManager.submitAction(actionType, parameters, { targetLabel: targetLabel ?? null });
  } catch (err) {
    return {
      id: "",
      awaitingApproval: false,
      succeeded: false,
      data: null,
      errorMessage: err instanceof Error ? err.message : "Could not submit this action.",
    };
  }

  if (action.status === "AWAITING_APPROVAL") {
    return { id: action.id, awaitingApproval: true, succeeded: false, data: null, errorMessage: null };
  }

  const settled = await agentManager.waitForActionSettlement(action.id, settlementTimeoutMsFor(actionType));
  if (!settled) {
    return { id: action.id, awaitingApproval: false, succeeded: false, data: null, errorMessage: "Timed out waiting for this action to finish." };
  }
  return {
    id: settled.id,
    awaitingApproval: false,
    succeeded: settled.status === "SUCCEEDED",
    data: settled.result,
    errorMessage: settled.errorMessage,
  };
}

function toFailure(outcome: SubmittedOutcome, defaultRetryable: boolean, fallbackMessage: string): StepOutcome {
  const detail = outcome.errorMessage ?? fallbackMessage;
  return { kind: "FAILED", detail, retryable: defaultRetryable && !isAgentUnavailableMessage(outcome.errorMessage) };
}

/**
 * Captures the current screen (active window, falling back to the full
 * desktop) and reports whether the active window title or analyzed
 * on-screen content contains `expectedText` — the deterministic
 * mechanism behind both VERIFY_SCREEN_CONTAINS and SAVE_FILE_AS's own
 * post-save check. Exact substring matching only — deliberately not a
 * fuzzy/semantic check, so it never produces a confident-sounding wrong
 * answer about something it can't actually confirm.
 */
async function captureAndCheckContains(expectedText: string): Promise<{ found: boolean; detail: string }> {
  let capture: ScreenCapture | null = null;

  const windowCapture = await submitAndSettle("screen.captureActiveWindow", {});
  if (windowCapture.succeeded) {
    capture = await screenCaptureService.getCaptureByActionId(windowCapture.id);
  }
  if (!capture) {
    const fullCapture = await submitAndSettle("screen.captureScreenshot", {});
    if (fullCapture.succeeded) {
      capture = await screenCaptureService.getCaptureByActionId(fullCapture.id);
    }
  }
  if (!capture) {
    return { found: false, detail: "Could not capture the screen to verify this." };
  }

  const needle = expectedText.trim().toLowerCase();
  if (!needle) {
    return { found: false, detail: "No expected text was given to verify." };
  }

  if (capture.activeWindowTitle && capture.activeWindowTitle.toLowerCase().includes(needle)) {
    return { found: true, detail: `The active window title ("${capture.activeWindowTitle}") contains "${expectedText}".` };
  }

  const analyzed = await screenVisionService.analyzeCapture(capture.id).catch(() => null);
  const finalCapture = analyzed ?? capture;

  if (finalCapture.visionDescription && finalCapture.visionDescription.toLowerCase().includes(needle)) {
    return { found: true, detail: `The analyzed screen description mentions "${expectedText}".` };
  }
  if (finalCapture.visionElements.some((element) => element.label?.toLowerCase().includes(needle))) {
    return { found: true, detail: `A detected on-screen element mentions "${expectedText}".` };
  }

  return {
    found: false,
    detail: `Neither the active window title nor the analyzed screen appears to show "${expectedText}".`,
  };
}

function readStringParam(parameters: unknown, name: string): string {
  if (typeof parameters !== "object" || parameters === null) return "";
  const value = (parameters as Record<string, unknown>)[name];
  return typeof value === "string" ? value : "";
}

async function handleLaunchApp(step: TaskStepRow): Promise<StepOutcome> {
  const appId = readStringParam(step.actionParameters, "appId");
  const launch = await submitAndSettle("app.launch", { appId });
  if (launch.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: launch.id };
  if (!launch.succeeded) return toFailure(launch, true, `Could not launch "${appId}".`);

  const check = await submitAndSettle("app.isRunning", { appId });
  const isRunning = check.succeeded && typeof check.data === "object" && check.data !== null && (check.data as Record<string, unknown>).isRunning === true;
  if (isRunning) {
    return { kind: "COMPLETED", detail: `"${appId}" was launched and is confirmed running.` };
  }
  return { kind: "FAILED", detail: `"${appId}" was launched, but NEXUS could not confirm it is running.`, retryable: true };
}

async function handleTypeText(step: TaskStepRow): Promise<StepOutcome> {
  const text = readStringParam(step.actionParameters, "text");
  const outcome = await submitAndSettle("input.typeText", { text });
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, false, "Could not type the text.");
  return { kind: "COMPLETED", detail: `Typed ${text.length} character(s).` };
}

async function handleSendShortcut(step: TaskStepRow): Promise<StepOutcome> {
  const shortcut = readStringParam(step.actionParameters, "shortcut");
  const outcome = await submitAndSettle("input.sendShortcut", { shortcut });
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, false, `Could not send the "${shortcut}" shortcut.`);
  return { kind: "COMPLETED", detail: `Sent the "${shortcut}" shortcut.` };
}

/**
 * Opens the active application's Save dialog, types a full path into
 * the filename field (the standard Windows trick for navigating a Save
 * dialog straight to a folder without clicking through the folder
 * tree), and confirms. A multi-action composite — see the module doc
 * comment for why an unexpected mid-way approval requirement here is
 * reported as a failed attempt rather than a resumable pause.
 */
async function handleSaveFileAs(step: TaskStepRow): Promise<StepOutcome> {
  const fileName = readStringParam(step.actionParameters, "fileName");
  const location = readStringParam(step.actionParameters, "location") || "Desktop";
  const fullPath = `%USERPROFILE%\\${location}\\${fileName}`;

  const openDialog = await submitAndSettle("input.sendShortcut", { shortcut: "save" });
  if (openDialog.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: openDialog.id };
  if (!openDialog.succeeded) return toFailure(openDialog, false, "Could not open the Save dialog.");

  const typePath = await submitAndSettle("input.typeText", { text: fullPath });
  if (typePath.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: typePath.id };
  if (!typePath.succeeded) return toFailure(typePath, false, "Could not type the save location.");

  const confirmSave = await submitAndSettle("input.sendShortcut", { shortcut: "enter" });
  if (confirmSave.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: confirmSave.id };
  if (!confirmSave.succeeded) return toFailure(confirmSave, false, "Could not confirm the save.");

  const verified = await captureAndCheckContains(fileName);
  if (verified.found) {
    return { kind: "COMPLETED", detail: `Saved as "${fileName}" in ${location} — verified: ${verified.detail}` };
  }
  return { kind: "FAILED", detail: `The save was sent, but NEXUS could not verify "${fileName}" was actually saved — ${verified.detail}`, retryable: false };
}

/** Finds a currently-visible element whose label matches the hint and clicks it through Sprint 5's observe-act-verify loop — always a fresh capture, never a remembered coordinate. */
async function handleVisionClick(step: TaskStepRow): Promise<StepOutcome> {
  const hint = readStringParam(step.actionParameters, "targetLabelHint").toLowerCase();
  if (!hint) return { kind: "FAILED", detail: "No target label hint was given for this click.", retryable: false };

  let capture: ScreenCapture | null = null;
  const windowCapture = await submitAndSettle("screen.captureActiveWindow", {});
  if (windowCapture.succeeded) capture = await screenCaptureService.getCaptureByActionId(windowCapture.id);
  if (!capture) {
    const fullCapture = await submitAndSettle("screen.captureScreenshot", {});
    if (fullCapture.succeeded) capture = await screenCaptureService.getCaptureByActionId(fullCapture.id);
  }
  if (!capture) return { kind: "FAILED", detail: "Could not capture the screen to find the target.", retryable: false };

  const analyzed = await screenVisionService.analyzeCapture(capture.id).catch(() => null);
  const finalCapture = analyzed ?? capture;

  const element = finalCapture.visionElements.find(
    (candidate) => candidate.type.toLowerCase() !== "window" && candidate.label?.toLowerCase().includes(hint),
  );
  if (!element) {
    return { kind: "FAILED", detail: `No on-screen element matching "${hint}" was found.`, retryable: false };
  }

  const target: VisionTarget = {
    captureId: finalCapture.id,
    elementId: element.id,
    type: element.type,
    label: element.label,
    boundingBox: element.boundingBox,
    source: element.source,
    confidence: element.confidence,
    capturedAt: finalCapture.capturedAt,
  };

  const result = await visionInteractionService.executeVisionAction({ actionKind: "click", target });
  if (result.status === "AWAITING_APPROVAL") {
    const blockingActionId = result.steps[result.steps.length - 1]?.agentActionId;
    if (blockingActionId) return { kind: "AWAITING_APPROVAL", blockingActionId };
    return { kind: "FAILED", detail: "This click needs approval, but NEXUS could not identify which pending action to resume.", retryable: false };
  }
  if (result.status === "SUCCEEDED") {
    return { kind: "COMPLETED", detail: result.message };
  }
  return { kind: "FAILED", detail: result.message, retryable: false };
}

async function handleVerifyScreenContains(step: TaskStepRow): Promise<StepOutcome> {
  const expectedText = readStringParam(step.actionParameters, "expectedText");
  const verified = await captureAndCheckContains(expectedText);
  if (verified.found) return { kind: "COMPLETED", detail: verified.detail };
  return { kind: "FAILED", detail: verified.detail, retryable: true };
}

async function executeStep(step: TaskStepRow): Promise<StepOutcome> {
  switch (step.actionKind as TaskStepActionKind) {
    case "LAUNCH_APP":
      return handleLaunchApp(step);
    case "TYPE_TEXT":
      return handleTypeText(step);
    case "SEND_SHORTCUT":
      return handleSendShortcut(step);
    case "SAVE_FILE_AS":
      return handleSaveFileAs(step);
    case "VISION_CLICK":
      return handleVisionClick(step);
    case "VERIFY_SCREEN_CONTAINS":
      return handleVerifyScreenContains(step);
    default:
      return { kind: "FAILED", detail: `"${step.actionKind}" is not a supported action.`, retryable: false };
  }
}

/** Best-effort re-capture before a retry — "reassess the current screen" — mirrors visionInteractionService's diagnostic capture. Never throws; a failure here never masks the original error. */
async function reassessScreen(): Promise<void> {
  await submitAndSettle("screen.captureActiveWindow", {}).catch(() => undefined);
}

async function markTaskStatus(taskId: string, status: TaskStatus, lastError: string | null): Promise<void> {
  await prisma.task.update({ where: { id: taskId }, data: { status, lastError } });
}

/**
 * Checks what actually happened to a step's previously-pending agent
 * action (set only for GRACEFULLY_PAUSABLE_ACTION_KINDS — see above) —
 * never resubmits it, only observes its current/eventual status, so
 * resuming a paused task can never duplicate the action a human is (or
 * already has) decided on.
 */
async function resolvePendingAgentAction(agentActionId: string): Promise<{ state: "STILL_PENDING" | "SUCCEEDED" | "FAILED"; detail: string }> {
  const action = await agentActionService.getAgentAction(agentActionId);
  if (!action) return { state: "FAILED", detail: "The pending action could no longer be found." };

  if (action.status === "AWAITING_APPROVAL" || action.status === "PENDING") {
    return { state: "STILL_PENDING", detail: "Still awaiting a decision." };
  }
  if (action.status === "RUNNING") {
    const settled = await agentManager.waitForActionSettlement(agentActionId, 15_000);
    if (!settled) return { state: "STILL_PENDING", detail: "Still running." };
    return settled.status === "SUCCEEDED"
      ? { state: "SUCCEEDED", detail: "Completed." }
      : { state: "FAILED", detail: settled.errorMessage ?? `Action ended as ${settled.status}.` };
  }
  if (action.status === "SUCCEEDED") return { state: "SUCCEEDED", detail: "Completed." };
  return { state: "FAILED", detail: action.errorMessage ?? `Action ended as ${action.status}.` };
}

/** The background loop: executes one task's steps in order until it completes, needs approval, fails, or is cancelled. Never awaited by the IPC layer — see `runTask`. */
async function executeTaskLoop(taskId: string): Promise<void> {
  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (cancelRequestedTaskIds.has(taskId)) {
        await markTaskStatus(taskId, "CANCELLED", null);
        await activityService.recordSystemEvent({ type: "WARNING", source: "TASK", message: `Task ${taskId} was cancelled.` });
        return;
      }

      const task = await prisma.task.findUnique({
        where: { id: taskId },
        include: { steps: { orderBy: { order: "asc" } } },
      });
      if (!task) return;

      const nextStep = task.steps.find((s) => s.status !== "COMPLETED" && s.status !== "SKIPPED") as TaskStepRow | undefined;
      if (!nextStep) {
        await markTaskStatus(taskId, "COMPLETED", null);
        await activityService.recordSystemEvent({ type: "INFO", source: "TASK", message: `Task "${task.title}" completed — all steps finished.` });
        return;
      }

      // 1. Resume a step that was cleanly paused mid-flight on one specific action.
      if (nextStep.pendingAgentActionId) {
        const resolution = await resolvePendingAgentAction(nextStep.pendingAgentActionId);
        if (resolution.state === "STILL_PENDING") {
          await markTaskStatus(taskId, "PAUSED", null);
          return;
        }
        if (resolution.state === "SUCCEEDED") {
          await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "COMPLETED", lastError: null, pendingAgentActionId: null } });
          await activityService.recordSystemEvent({ type: "INFO", source: "TASK", message: `Step ${nextStep.order} of "${task.title}" completed after approval.` });
          continue;
        }
        await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "FAILED", lastError: resolution.detail, pendingAgentActionId: null } });
        await markTaskStatus(taskId, "FAILED", `Step ${nextStep.order} ("${nextStep.description}") failed: ${resolution.detail}`);
        await activityService.recordSystemEvent({ type: "ERROR", source: "TASK", message: `Task "${task.title}" failed at step ${nextStep.order}: ${resolution.detail}` });
        return;
      }

      // 2. The step-level (plan-time) approval gate.
      if (nextStep.requiresApproval) {
        const approval = await prisma.approvalRequest.findFirst({
          where: { taskStepId: nextStep.id },
          orderBy: { requestedAt: "desc" },
        });
        if (!approval || approval.status === "PENDING") {
          if (nextStep.status !== "AWAITING_APPROVAL") {
            await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "AWAITING_APPROVAL" } });
          }
          await markTaskStatus(taskId, "PAUSED", null);
          return;
        }
        if (approval.status === "DENIED") {
          await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "FAILED", lastError: "Approval was denied." } });
          await markTaskStatus(taskId, "FAILED", `Step ${nextStep.order} ("${nextStep.description}") was denied approval.`);
          await activityService.recordSystemEvent({ type: "WARNING", source: "TASK", message: `Task "${task.title}" stopped: step ${nextStep.order} was denied approval.` });
          return;
        }
        // APPROVED — fall through and execute.
      }

      if (!nextStep.actionKind) {
        await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "SKIPPED", lastError: null } });
        await activityService.recordSystemEvent({
          type: "INFO",
          source: "TASK",
          message: `Step ${nextStep.order} of "${task.title}" has no supported action — skipped as informational-only.`,
        });
        continue;
      }

      const attemptNumber = nextStep.attemptCount + 1;
      await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "RUNNING", attemptCount: attemptNumber } });

      const outcome = await executeStep(nextStep);

      if (outcome.kind === "AWAITING_APPROVAL") {
        const actionKind = nextStep.actionKind as TaskStepActionKind;
        if (GRACEFULLY_PAUSABLE_ACTION_KINDS.has(actionKind)) {
          await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "AWAITING_APPROVAL", pendingAgentActionId: outcome.blockingActionId } });
          await prisma.approvalRequest
            .updateMany({ where: { agentActionId: outcome.blockingActionId }, data: { taskStepId: nextStep.id } })
            .catch(() => undefined);
          await markTaskStatus(taskId, "PAUSED", null);
          await activityService.recordSystemEvent({ type: "INFO", source: "TASK", message: `Task "${task.title}" paused: step ${nextStep.order} needs approval.` });
        } else {
          const detail =
            "This step needs approval partway through a multi-part action that NEXUS cannot safely pause mid-way through. " +
            "Review the pending action on the Agent page, confirm what actually happened on screen, then run this task again — " +
            "NEXUS will attempt this step again from the start.";
          await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "FAILED", lastError: detail } });
          await markTaskStatus(taskId, "FAILED", `Step ${nextStep.order} ("${nextStep.description}") failed: ${detail}`);
          await activityService.recordSystemEvent({ type: "ERROR", source: "TASK", message: `Task "${task.title}" failed at step ${nextStep.order}: unexpected approval requirement.` });
        }
        return;
      }

      if (outcome.kind === "COMPLETED") {
        await prisma.taskStep.update({ where: { id: nextStep.id }, data: { status: "COMPLETED", lastError: null, pendingAgentActionId: null } });
        await activityService.recordSystemEvent({ type: "INFO", source: "TASK", message: `Step ${nextStep.order} of "${task.title}" completed: ${outcome.detail}` });
        continue;
      }

      // FAILED
      const actionKind = nextStep.actionKind as TaskStepActionKind;
      const canRetry = outcome.retryable && RETRYABLE_ACTION_KINDS.has(actionKind) && attemptNumber < MAX_STEP_ATTEMPTS;
      await prisma.taskStep.update({
        where: { id: nextStep.id },
        data: { status: canRetry ? "PENDING" : "FAILED", lastError: outcome.detail, pendingAgentActionId: null },
      });
      if (canRetry) {
        await activityService.recordSystemEvent({
          type: "WARNING",
          source: "TASK",
          message: `Step ${nextStep.order} of "${task.title}" failed (attempt ${attemptNumber}/${MAX_STEP_ATTEMPTS}) — reassessing the screen and retrying: ${outcome.detail}`,
        });
        await reassessScreen();
        continue;
      }

      await markTaskStatus(taskId, "FAILED", `Step ${nextStep.order} ("${nextStep.description}") failed: ${outcome.detail}`);
      await activityService.recordSystemEvent({ type: "ERROR", source: "TASK", message: `Task "${task.title}" failed at step ${nextStep.order}: ${outcome.detail}` });
      return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected orchestration error.";
    await markTaskStatus(taskId, "FAILED", message).catch(() => undefined);
    await activityService
      .recordSystemEvent({ type: "ERROR", source: "TASK", message: `Task ${taskId} failed unexpectedly: ${message}` })
      .catch(() => undefined);
  } finally {
    runningTaskIds.delete(taskId);
    cancelRequestedTaskIds.delete(taskId);
  }
}

/**
 * Starts (from PENDING) or resumes (from PAUSED/FAILED) a task's
 * execution. Re-entrant-safe: calling this again while the task is
 * already running in this process just returns its current state
 * instead of starting a second concurrent loop over the same steps.
 * Returns immediately once the task is marked RUNNING — the loop
 * itself runs in the background; callers see progress by re-fetching
 * the task (the same `tasks:get` polling the Tasks page and floating
 * assistant already do for agent actions).
 */
export async function runTask(taskId: string): Promise<TaskDetail> {
  if (runningTaskIds.has(taskId)) {
    const current = await taskService.getTask(taskId);
    if (!current) throw new Error(`Task "${taskId}" was not found.`);
    return current;
  }

  // Claim the "running" slot SYNCHRONOUSLY, before any `await` — two
  // `runTask()` calls issued back-to-back (e.g. a double click) both run
  // their synchronous prologue before either one's first `await`
  // resolves, so checking-and-setting `runningTaskIds` only after an
  // await would let both slip past the guard and start a second
  // concurrent loop over the same steps.
  runningTaskIds.add(taskId);
  try {
    const task = await taskService.getTask(taskId);
    if (!task) throw new Error(`Task "${taskId}" was not found.`);
    if (task.status === "COMPLETED" || task.status === "CANCELLED") {
      throw new Error(`"${task.title}" is already ${task.status.toLowerCase()} and cannot be run again.`);
    }

    const wasFreshStart = task.status === "PENDING";
    cancelRequestedTaskIds.delete(taskId);
    await markTaskStatus(taskId, "RUNNING", null);
    await activityService.recordSystemEvent({
      type: "INFO",
      source: "TASK",
      message: `Task "${task.title}" ${wasFreshStart ? "started" : "resumed"}.`,
    });
  } catch (err) {
    // Never actually started the loop — release the slot so a
    // subsequent, valid call isn't blocked by this failed attempt.
    runningTaskIds.delete(taskId);
    throw err;
  }

  void executeTaskLoop(taskId);

  const updated = await taskService.getTask(taskId);
  if (!updated) throw new Error("Task vanished immediately after starting.");
  return updated;
}

/**
 * Stops a task safely: if it's actively running, asks the loop to stop
 * at the next between-steps checkpoint (never aborts an action already
 * in flight — Emergency STOP is the existing mechanism for that); if
 * it's idle (PENDING/PAUSED/FAILED), marks it CANCELLED immediately.
 */
export async function cancelTask(taskId: string): Promise<TaskDetail> {
  const task = await taskService.getTask(taskId);
  if (!task) throw new Error(`Task "${taskId}" was not found.`);

  if (task.status === "COMPLETED" || task.status === "CANCELLED") {
    return task;
  }

  if (runningTaskIds.has(taskId)) {
    cancelRequestedTaskIds.add(taskId);
  } else {
    await markTaskStatus(taskId, "CANCELLED", null);
    await activityService.recordSystemEvent({ type: "WARNING", source: "TASK", message: `Task "${task.title}" was cancelled by the user.` });
  }

  const updated = await taskService.getTask(taskId);
  if (!updated) throw new Error("Task vanished while cancelling.");
  return updated;
}

/**
 * Decides one approval request AND, if it was blocking a task step
 * (`taskStepId` set — see the AWAITING_APPROVAL handling in
 * `executeTaskLoop` above), immediately resumes that task's execution
 * loop in the background. This is the only entry point the IPC layer
 * uses for `approvals:decide` — deciding an approval used to leave a
 * paused task sitting in the database until something else happened to
 * call `runTask()` again (a user noticing and clicking "Resume" on the
 * Tasks page). That's a real gap for both outcomes: an APPROVED
 * decision wouldn't actually execute until someone resumed, and a
 * DENIED decision wouldn't even get recorded as the step's failure
 * until then either — the task just looked permanently "Paused" with no
 * indication anything had been decided. Resuming here, right after the
 * decision, is the same `runTask()` any dashboard "Resume" click
 * already uses — no second execution path.
 */
export async function resumeAfterApprovalDecision(
  approvalRequestId: string,
  decision: "APPROVED" | "DENIED",
): Promise<ApprovalRequest> {
  const resolved = await agentManager.decideApproval(approvalRequestId, decision);
  if (resolved.taskStepId) {
    const step = await prisma.taskStep.findUnique({ where: { id: resolved.taskStepId }, select: { taskId: true } });
    if (step) {
      // Fire-and-forget, same as every other `runTask()` call — the
      // caller (the approvals:decide IPC handler) gets the resolved
      // approval back immediately; the task's own polling picks up
      // progress as it happens.
      void runTask(step.taskId).catch(() => undefined);
    }
  }
  return resolved;
}
