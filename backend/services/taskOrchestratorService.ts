import { prisma } from "../db/client";
import * as agentManager from "../agent/agentManager";
import * as agentActionService from "./agentActionService";
import * as activityService from "./activityService";
import * as screenCaptureService from "./screenCaptureService";
import * as screenVisionService from "./screenVisionService";
import * as visionInteractionService from "./visionInteractionService";
import * as taskService from "./taskService";
import { createAiProvider } from "../ai/providerFactory";
import { runReplanTurn, type ReplanContext, type ReplanStepContext } from "../ai/replanEngine";
import { AGENT_ACTION_CATALOG, type AgentActionType } from "../../shared/types/agentActions";
import { APPROVED_APPLICATIONS } from "../../shared/types/agentApprovedApps";
import {
  REPLAN_ELIGIBLE_ACTION_KINDS,
  MAX_REPLAN_LIMIT,
  substitutePlaceholders,
  summarizeTaskSteps,
  type TaskStepActionKind,
} from "../../shared/types/taskOrchestration";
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
 *
 * Sprint 8 adds three things on top of the Sprint 6/7 loop below, all
 * additive — nothing here changes how a step that already worked keeps
 * working:
 *  - Observation: `handleLaunchApp` records the active window title
 *    before/after launching and flags an unexpected-looking result
 *    (`UNEXPECTED_STATE`) instead of assuming success just because the
 *    launch command was accepted.
 *  - Adaptive recovery: `attemptReplan` asks the AI (via the existing
 *    provider/schema infrastructure — backend/ai/replanEngine.ts, a
 *    sibling of conversationEngine.ts) to propose a different approach
 *    for the REMAINING plan when a replan-eligible step exhausts its
 *    retries, bounded by `Task.replanCount`/`maxReplans` and never
 *    touching a completed step or an approval decision.
 *  - Completion intelligence: every terminal transition now computes a
 *    `completionSummary`/`fullyVerified` from the task's actual step
 *    outcomes (shared/types/taskOrchestration.ts#summarizeTaskSteps)
 *    instead of the dashboard only ever seeing a bare status.
 *
 * Sprint 9 adds multi-application workflow coordination on top, again
 * entirely by reusing the pieces above — no new execution engine:
 *  - `ensureRequiredAppActive` runs before `executeStep` whenever a
 *    step declares `requiredApp` (set by the AI planner — see
 *    buildSystemPrompt's "MULTI-APPLICATION WORKFLOWS" guidance) and
 *    switches/launches that application via the same observe-then-act
 *    pattern as `handleLaunchApp`, so NEXUS never assumes an application
 *    is already focused just because an earlier stage launched it.
 *  - `activateOrLaunchApp` is the shared primitive behind both that
 *    check and the new explicit ACTIVATE_APP step kind: prefer
 *    `app.activateWindow` (bring an already-open app forward) over
 *    `app.launch` (always starts a fresh process) whenever possible.
 *  - Cross-application information transfer: `handleCaptureClipboard`
 *    reads the real OS clipboard and records it server-side under a
 *    named key (`taskService.recordCapturedValue`) — never exposed to
 *    the renderer, only the key names are (`Task.capturedDataKeys`).
 *    `handleSetClipboard`, `handleTypeText`, and `handleSaveFileAs` all
 *    resolve `{{key}}` references against that captured data via
 *    `substitutePlaceholders`, which fails the step (never silently
 *    guesses) if a referenced key was never captured.
 *  - File-management workflow primitives: `handleListDirectory`,
 *    `handleVerifyDirectoryContains`, and `handleMoveFile` are thin
 *    wrappers over the existing sandboxed `fs.*` agent actions.
 *  - A required-app activation failure is folded into the existing
 *    UNEXPECTED_STATE/replan path via `StepOutcome`'s new
 *    `forceReplanEligible` flag, so e.g. a TYPE_TEXT step whose
 *    required application couldn't be brought to the foreground is
 *    still eligible for adaptive replanning even though TYPE_TEXT
 *    itself is deliberately not in `REPLAN_ELIGIBLE_ACTION_KINDS`.
 */

const MAX_STEP_ATTEMPTS = 3;
/** Hard ceiling on how many times `executeTaskLoop`'s own `while` may
 * iterate for a single `runTask()` call — a defensive backstop against
 * any future logic bug causing a tight loop, independent of (and much
 * higher than) the replanning/retry limits below which are the actual
 * expected bounds. */
const MAX_LOOP_ITERATIONS = 500;

/** Action kinds whose entire effect is one single underlying agent
 * action — if THAT action ends up needing approval, the step can be
 * cleanly paused and resumed later once it's decided, because nothing
 * else needs to happen once it settles. */
const GRACEFULLY_PAUSABLE_ACTION_KINDS: ReadonlySet<TaskStepActionKind> = new Set([
  "LAUNCH_APP",
  "TYPE_TEXT",
  "SEND_SHORTCUT",
  // Sprint 9: ACTIVATE_APP mirrors LAUNCH_APP (its own underlying agent
  // actions are all LOW-permission and never require approval in
  // practice, but it's grouped the same way for consistency); MOVE_FILE,
  // CAPTURE_CLIPBOARD, SET_CLIPBOARD, LIST_DIRECTORY, and
  // VERIFY_DIRECTORY_CONTAINS are each exactly one underlying agent
  // action, cleanly pausable/resumable the same way TYPE_TEXT/
  // SEND_SHORTCUT are — none of them currently has a dynamic approval
  // branch (see requiresApprovalForInvocation), but grouping them here
  // means a future one wouldn't strand the task in an unrecoverable
  // FAILED state.
  "ACTIVATE_APP",
  "MOVE_FILE",
  "CAPTURE_CLIPBOARD",
  "SET_CLIPBOARD",
  "LIST_DIRECTORY",
  "VERIFY_DIRECTORY_CONTAINS",
]);

/** Action kinds safe to retry automatically: nothing they do can be
 * partially/destructively repeated (launching twice just opens another
 * window; re-checking the screen never changes anything). Mirrors the
 * same conservative judgment shared/types/visionActions.ts already
 * applies to moveMouse/scroll. */
const RETRYABLE_ACTION_KINDS: ReadonlySet<TaskStepActionKind> = new Set([
  "LAUNCH_APP",
  "VERIFY_SCREEN_CONTAINS",
  // Sprint 9: ACTIVATE_APP is the multi-application equivalent of
  // LAUNCH_APP; LIST_DIRECTORY/VERIFY_DIRECTORY_CONTAINS are read-only,
  // same reasoning as VERIFY_SCREEN_CONTAINS.
  "ACTIVATE_APP",
  "LIST_DIRECTORY",
  "VERIFY_DIRECTORY_CONTAINS",
]);

/** Window titles that look like an error dialog or a stuck/unresponsive
 * window rather than the application that was actually launched — a
 * deliberately narrow, documented heuristic (see handleLaunchApp) for
 * Sprint 8's "detect a dialog or unexpected screen" observation
 * requirement. It only ever flags a step for a closer look (and,
 * possibly, adaptive replanning) — it never fails a task on its own. */
const UNEXPECTED_DIALOG_PATTERN = /error|not responding|exception|access\s*denied|warning|troubleshoot|crash/i;

type StepOutcome =
  | { kind: "COMPLETED"; detail: string; observation?: string | null }
  | { kind: "FAILED"; detail: string; retryable: boolean; observation?: string | null }
  | { kind: "UNEXPECTED_STATE"; detail: string; observation?: string | null; forceReplanEligible?: boolean }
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
  alternativeActionKind: string | null;
  alternativeActionParameters: unknown;
  expectedOutcome: string | null;
  attemptCount: number;
  lastError: string | null;
  pendingAgentActionId: string | null;
  /** Sprint 9: which workflow stage/required application this step belongs to — see shared/types/models.ts#TaskStep. */
  stage?: string | null;
  requiredApp?: string | null;
}

/** Looks up an approved application's display label by id — the same catalog `app.launch`/`app.activateWindow` validate against, imported here only to build human-readable messages (never to decide what's allowed; agentManager/agent still enforce that independently). */
function approvedAppLabel(appId: string): string {
  return APPROVED_APPLICATIONS.find((app) => app.id === appId)?.label ?? appId;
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

/**
 * Sprint 8 observation: the lightweight "what does the desktop look like
 * right now" probe, via the existing `app.getActiveWindow` agent action.
 * Never throws — an observation failure never masks a step's real
 * outcome, it just means NEXUS has less to compare against.
 */
async function observeActiveWindowTitle(): Promise<string | null> {
  const outcome = await submitAndSettle("app.getActiveWindow", {});
  if (!outcome.succeeded || typeof outcome.data !== "object" || outcome.data === null) return null;
  const title = (outcome.data as Record<string, unknown>).title;
  return typeof title === "string" ? title : null;
}

/**
 * Sprint 8 observation + adaptive recovery's canonical example: launch
 * an approved app, observe the desktop before and after, and recognize
 * the difference between "it opened", "it didn't", and "something
 * launched but doesn't look like what was expected." Only the first case
 * completes the step; the other two are failures the orchestrator can
 * reason about (UNEXPECTED_STATE is always replan-eligible; a plain
 * not-running FAILED is retried a bounded number of times before
 * replanning is considered — see `REPLAN_ELIGIBLE_ACTION_KINDS`).
 */
async function handleLaunchApp(step: TaskStepRow): Promise<StepOutcome> {
  const appId = readStringParam(step.actionParameters, "appId");
  const before = await observeActiveWindowTitle();

  const launch = await submitAndSettle("app.launch", { appId });
  if (launch.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: launch.id };
  if (!launch.succeeded) return toFailure(launch, true, `Could not launch "${appId}".`);

  const check = await submitAndSettle("app.isRunning", { appId });
  const isRunning = check.succeeded && typeof check.data === "object" && check.data !== null && (check.data as Record<string, unknown>).isRunning === true;
  const after = await observeActiveWindowTitle();
  const observation = `Active window before: ${before ?? "unknown"} → after launching "${appId}": ${after ?? "unknown"}.`;

  if (!isRunning) {
    return {
      kind: "FAILED",
      detail: `"${appId}" was launched, but NEXUS could not confirm it is running.`,
      retryable: true,
      observation,
    };
  }

  if (after && UNEXPECTED_DIALOG_PATTERN.test(after)) {
    return {
      kind: "UNEXPECTED_STATE",
      detail: `"${appId}" launched, but the active window ("${after}") looks like an unexpected dialog or error rather than the application itself.`,
      observation,
    };
  }

  return { kind: "COMPLETED", detail: `"${appId}" was launched and is confirmed running.`, observation };
}

/**
 * Sprint 9's shared "make this application the active one" primitive,
 * deliberately separate from `handleLaunchApp` above rather than a
 * refactor of it (that function is already tested and used by the
 * explicit LAUNCH_APP step kind) — but following the same
 * observe-before-assuming discipline: never report success just
 * because a launch/activate command was issued.
 *
 * Order of attempts, cheapest/least-disruptive first:
 *  1. Already focused? (the active window title already matches this
 *     app's label) — nothing to do.
 *  2. Running but not focused? Bring it forward with
 *     `app.activateWindow` — this is what makes ACTIVATE_APP different
 *     from LAUNCH_APP: it never starts a second process.
 *  3. Not running at all? Fall back to `app.launch`, same confirmation
 *     check `handleLaunchApp` uses.
 */
async function activateOrLaunchApp(appId: string): Promise<{ ok: boolean; detail: string; observation: string }> {
  const label = approvedAppLabel(appId);
  const before = await observeActiveWindowTitle();

  if (before && before.toLowerCase().includes(label.toLowerCase())) {
    return { ok: true, detail: `"${label}" is already the active application.`, observation: `Active window: ${before}.` };
  }

  const runningCheck = await submitAndSettle("app.isRunning", { appId });
  const isRunning =
    runningCheck.succeeded &&
    typeof runningCheck.data === "object" &&
    runningCheck.data !== null &&
    (runningCheck.data as Record<string, unknown>).isRunning === true;

  if (isRunning) {
    const activate = await submitAndSettle("app.activateWindow", { titleHint: label });
    const activated =
      activate.succeeded &&
      typeof activate.data === "object" &&
      activate.data !== null &&
      (activate.data as Record<string, unknown>).activated === true;
    const after = await observeActiveWindowTitle();
    const observation = `Active window before: ${before ?? "unknown"} → after activating "${label}": ${after ?? "unknown"}.`;
    if (activated && after && after.toLowerCase().includes(label.toLowerCase())) {
      return { ok: true, detail: `"${label}" was already running and is now the active window.`, observation };
    }
    return {
      ok: false,
      detail: `"${label}" appears to be running, but NEXUS could not bring it to the foreground (active window is now "${after ?? "unknown"}").`,
      observation,
    };
  }

  const launch = await submitAndSettle("app.launch", { appId });
  if (!launch.succeeded) {
    return { ok: false, detail: launch.errorMessage ?? `Could not launch "${label}".`, observation: `Active window before attempting to launch "${label}": ${before ?? "unknown"}.` };
  }
  const confirmRunning = await submitAndSettle("app.isRunning", { appId });
  const nowRunning =
    confirmRunning.succeeded &&
    typeof confirmRunning.data === "object" &&
    confirmRunning.data !== null &&
    (confirmRunning.data as Record<string, unknown>).isRunning === true;
  const after = await observeActiveWindowTitle();
  const observation = `Active window before: ${before ?? "unknown"} → after launching "${label}": ${after ?? "unknown"}.`;
  if (!nowRunning) {
    return { ok: false, detail: `"${label}" was launched, but NEXUS could not confirm it is running.`, observation };
  }
  if (after && UNEXPECTED_DIALOG_PATTERN.test(after)) {
    return {
      ok: false,
      detail: `"${label}" launched, but the active window ("${after}") looks like an unexpected dialog or error rather than the application itself.`,
      observation,
    };
  }
  return { ok: true, detail: `"${label}" was not yet running, so NEXUS launched it and confirmed it is now active.`, observation };
}

/** The explicit ACTIVATE_APP step kind — a normal, retryable-on-failure step, as opposed to `ensureRequiredAppActive` below which is a pre-check NEXUS runs on NEXUS's own initiative before any step that declares `requiredApp`. */
async function handleActivateApp(step: TaskStepRow): Promise<StepOutcome> {
  const appId = readStringParam(step.actionParameters, "appId");
  const result = await activateOrLaunchApp(appId);
  if (result.ok) return { kind: "COMPLETED", detail: result.detail, observation: result.observation };
  return { kind: "FAILED", detail: result.detail, retryable: true, observation: result.observation };
}

/**
 * Sprint 9's application-context-management gate: called from
 * `executeTaskLoop` right before `executeStep` whenever the next step
 * declares `requiredApp`. Returns `null` to mean "proceed, the right
 * application is focused" and a `StepOutcome` to short-circuit
 * `executeStep` entirely when it isn't (and couldn't be made so). This
 * is the concrete enforcement of "never assume an app opened just
 * because a launch command was issued, and switch automatically when
 * the workflow's next operation needs a different application" —
 * without the AI planner having to insert an explicit ACTIVATE_APP step
 * before every single app-specific action.
 */
async function ensureRequiredAppActive(appId: string): Promise<StepOutcome | null> {
  const result = await activateOrLaunchApp(appId);
  if (result.ok) return null;
  return {
    kind: "UNEXPECTED_STATE",
    detail: `This step needs "${approvedAppLabel(appId)}" focused, but NEXUS could not make that so: ${result.detail}`,
    observation: result.observation,
    forceReplanEligible: true,
  };
}

async function handleTypeText(step: TaskStepRow): Promise<StepOutcome> {
  const rawText = readStringParam(step.actionParameters, "text");
  const captured = await taskService.getCapturedData(step.taskId);
  const substituted = substitutePlaceholders(rawText, captured);
  if (!substituted.ok) {
    return { kind: "FAILED", detail: `Could not type this text: ${substituted.error}`, retryable: false };
  }
  const text = substituted.text;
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
  const rawFileName = readStringParam(step.actionParameters, "fileName");
  const captured = await taskService.getCapturedData(step.taskId);
  const substituted = substitutePlaceholders(rawFileName, captured);
  if (!substituted.ok) {
    return { kind: "FAILED", detail: `Could not save this file: ${substituted.error}`, retryable: false };
  }
  const fileName = substituted.text;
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

/**
 * Sprint 9 cross-application information transfer, the capture side:
 * reads the real OS clipboard (populated by a prior copy — typically a
 * SEND_SHORTCUT "copy" step) and records it server-side under
 * `captureKey` via `taskService.recordCapturedValue`. Fails rather than
 * recording an empty value, since a silent empty capture would later
 * surface as a confusingly blank `{{key}}` substitution instead of a
 * clear error at the point something actually went wrong. The detail
 * message deliberately never includes the captured text itself — only
 * its length and key name — the same "never expose sensitive content in
 * logs" discipline the rest of this module already follows for
 * typed/screen text.
 */
async function handleCaptureClipboard(step: TaskStepRow): Promise<StepOutcome> {
  const captureKey = readStringParam(step.actionParameters, "captureKey");
  const outcome = await submitAndSettle("clipboard.readText", {});
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, true, "Could not read the clipboard.");
  const text = typeof outcome.data === "object" && outcome.data !== null ? (outcome.data as Record<string, unknown>).text : null;
  if (typeof text !== "string" || text.length === 0) {
    return { kind: "FAILED", detail: "The clipboard is empty — nothing to capture. Copy the intended content first.", retryable: false };
  }
  await taskService.recordCapturedValue(step.taskId, captureKey, text);
  return { kind: "COMPLETED", detail: `Captured ${text.length} character(s) from the clipboard as "${captureKey}".` };
}

/**
 * The transfer side: stages text on the real clipboard ahead of a
 * SEND_SHORTCUT "paste" — used when NEXUS is composing content itself
 * from previously captured information rather than literally copying a
 * live selection. Resolves `{{key}}` references the same way
 * `handleTypeText`/`handleSaveFileAs` do, with the same fail-closed
 * behavior on a missing key.
 */
async function handleSetClipboard(step: TaskStepRow): Promise<StepOutcome> {
  const rawText = readStringParam(step.actionParameters, "text");
  const captured = await taskService.getCapturedData(step.taskId);
  const substituted = substitutePlaceholders(rawText, captured);
  if (!substituted.ok) {
    return { kind: "FAILED", detail: `Could not set the clipboard: ${substituted.error}`, retryable: false };
  }
  const outcome = await submitAndSettle("clipboard.writeText", { text: substituted.text });
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, true, "Could not set the clipboard.");
  return { kind: "COMPLETED", detail: `Set the clipboard to ${substituted.text.length} character(s).` };
}

interface DirectoryEntry {
  name: string;
  type: string;
}

function readDirectoryEntries(data: unknown): DirectoryEntry[] {
  if (typeof data !== "object" || data === null) return [];
  const entries = (data as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry): entry is DirectoryEntry => typeof entry === "object" && entry !== null && typeof (entry as DirectoryEntry).name === "string",
  );
}

/** The file-management-workflow "see what's there" step — a thin wrapper over the existing sandboxed `fs.listDirectory` agent action. */
async function handleListDirectory(step: TaskStepRow): Promise<StepOutcome> {
  const dirPath = readStringParam(step.actionParameters, "path");
  const outcome = await submitAndSettle("fs.listDirectory", dirPath ? { path: dirPath } : {});
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, true, "Could not list this directory.");
  const entries = readDirectoryEntries(outcome.data);
  const summary = entries.length === 0 ? "(empty)" : entries.map((entry) => `${entry.name} (${entry.type})`).join(", ");
  return { kind: "COMPLETED", detail: `Directory "${dirPath || "."}" contains: ${summary}` };
}

/** The filesystem-domain equivalent of VERIFY_SCREEN_CONTAINS — a deterministic, disk-based check rather than a screen capture, for verifying a file-organization outcome. */
async function handleVerifyDirectoryContains(step: TaskStepRow): Promise<StepOutcome> {
  const dirPath = readStringParam(step.actionParameters, "path");
  const expectedEntryName = readStringParam(step.actionParameters, "expectedEntryName");
  const outcome = await submitAndSettle("fs.listDirectory", dirPath ? { path: dirPath } : {});
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, true, "Could not verify this directory's contents.");
  const entries = readDirectoryEntries(outcome.data);
  const needle = expectedEntryName.trim().toLowerCase();
  const match = entries.find((entry) => entry.name.toLowerCase().includes(needle));
  if (match) {
    return { kind: "COMPLETED", detail: `Found "${match.name}" in "${dirPath || "."}" — matches "${expectedEntryName}".` };
  }
  return {
    kind: "FAILED",
    detail: `"${dirPath || "."}" does not contain anything matching "${expectedEntryName}" (found: ${entries.map((e) => e.name).join(", ") || "nothing"}).`,
    retryable: true,
  };
}

/** The file-organization primitive — moves/renames a file inside the approved workspace via the existing sandboxed `fs.moveFile` agent action. Overwriting an existing destination always requires approval (enforced by `requiresApprovalForInvocation`, not re-implemented here). */
async function handleMoveFile(step: TaskStepRow): Promise<StepOutcome> {
  const from = readStringParam(step.actionParameters, "from");
  const to = readStringParam(step.actionParameters, "to");
  const overwrite = readStringParam(step.actionParameters, "overwrite") === "true";
  const outcome = await submitAndSettle("fs.moveFile", { from, to, overwrite });
  if (outcome.awaitingApproval) return { kind: "AWAITING_APPROVAL", blockingActionId: outcome.id };
  if (!outcome.succeeded) return toFailure(outcome, false, `Could not move "${from}" to "${to}".`);
  return { kind: "COMPLETED", detail: `Moved "${from}" to "${to}".` };
}

async function executeStep(step: TaskStepRow): Promise<StepOutcome> {
  switch (step.actionKind as TaskStepActionKind) {
    case "LAUNCH_APP":
      return handleLaunchApp(step);
    case "ACTIVATE_APP":
      return handleActivateApp(step);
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
    case "CAPTURE_CLIPBOARD":
      return handleCaptureClipboard(step);
    case "SET_CLIPBOARD":
      return handleSetClipboard(step);
    case "LIST_DIRECTORY":
      return handleListDirectory(step);
    case "VERIFY_DIRECTORY_CONTAINS":
      return handleVerifyDirectoryContains(step);
    case "MOVE_FILE":
      return handleMoveFile(step);
    default:
      return { kind: "FAILED", detail: `"${step.actionKind}" is not a supported action.`, retryable: false };
  }
}

/** Best-effort re-capture before a retry — "reassess the current screen" — mirrors visionInteractionService's diagnostic capture. Never throws; a failure here never masks the original error. */
async function reassessScreen(): Promise<void> {
  await submitAndSettle("screen.captureActiveWindow", {}).catch(() => undefined);
}

/**
 * Marks a task's status. For a terminal status (COMPLETED/FAILED/
 * CANCELLED) this is also Sprint 8's completion-intelligence boundary:
 * it recomputes `completionSummary`/`fullyVerified` from the task's
 * actual, current step outcomes
 * (shared/types/taskOrchestration.ts#summarizeTaskSteps) every time,
 * rather than trusting whatever the caller believes happened — so a
 * task can never be reported COMPLETED-and-verified merely because every
 * step's action was issued.
 */
async function markTaskStatus(taskId: string, status: TaskStatus, lastError: string | null): Promise<void> {
  if (status === "COMPLETED" || status === "FAILED" || status === "CANCELLED") {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { replanCount: true, steps: { select: { status: true, actionKind: true, lastError: true } } },
    });
    if (task) {
      const { completionSummary, fullyVerified } = summarizeTaskSteps(task.steps, task.replanCount);
      const prefix = status === "CANCELLED" ? "Cancelled by the user. " : "";
      await prisma.task.update({
        where: { id: taskId },
        data: { status, lastError, completionSummary: `${prefix}${completionSummary}`, fullyVerified },
      });
      return;
    }
  }
  await prisma.task.update({ where: { id: taskId }, data: { status, lastError } });
}

function toReplanStepContext(step: { description: string; actionKind: string | null; actionParameters: unknown }): ReplanStepContext {
  return {
    description: step.description,
    actionKind: step.actionKind,
    actionParameters: (step.actionParameters as Record<string, unknown> | null) ?? null,
  };
}

/** True when a proposed replacement step is, for practical purposes, the exact same action with the exact same parameters as the step that just failed — declined rather than applied, since repeating it is not a genuine alternative. */
function isSameAsFailedAction(
  proposed: { actionKind: string | null; actionParameters: Record<string, unknown> | null },
  failed: { actionKind: string | null; actionParameters: unknown },
): boolean {
  if (!proposed.actionKind || proposed.actionKind !== failed.actionKind) return false;
  return JSON.stringify(proposed.actionParameters ?? {}) === JSON.stringify(failed.actionParameters ?? {});
}

/**
 * Sprint 8 adaptive recovery's decision point: given a step that just
 * failed (or observed something unexpected) in a replan-eligible way,
 * asks the AI for a genuinely different approach to the task's remaining
 * steps and, if one validates and looks real, applies it — superseding
 * (never deleting) the steps it replaces and inserting the proposal as
 * new, normally-gated steps. Returns `{ handled: false }` for every
 * reason replanning doesn't happen (not eligible, limit reached, AI
 * unavailable/failed, no safe alternative) so the caller falls back to
 * its own ordinary FAILED handling — this function never marks the task
 * itself as failed.
 *
 * `options.forceEligible` (Sprint 9) bypasses the
 * `REPLAN_ELIGIBLE_ACTION_KINDS` gate — used only for a step that failed
 * because its REQUIRED APPLICATION couldn't be brought to the
 * foreground (`ensureRequiredAppActive`), which is a multi-application
 * context problem rather than a property of the step's own action kind;
 * a TYPE_TEXT step blocked on a missing application is just as
 * replan-worthy as a LAUNCH_APP step that failed outright, even though
 * TYPE_TEXT itself is deliberately not in the normal eligible set.
 */
async function attemptReplan(
  taskId: string,
  failedStep: TaskStepRow,
  failureDetail: string,
  options: { forceEligible?: boolean } = {},
): Promise<{ handled: boolean }> {
  const actionKind = failedStep.actionKind as TaskStepActionKind | null;
  const eligible = options.forceEligible === true || (actionKind !== null && REPLAN_ELIGIBLE_ACTION_KINDS.has(actionKind));
  if (!eligible) {
    return { handled: false };
  }

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    include: { steps: { orderBy: { order: "asc" } } },
  });
  if (!task) return { handled: false };

  const maxReplans = Math.min(task.maxReplans, MAX_REPLAN_LIMIT);
  if (task.replanCount >= maxReplans) {
    await activityService.recordSystemEvent({
      type: "WARNING",
      source: "TASK",
      message: `Task "${task.title}" reached its automatic-replanning limit (${maxReplans}) — not attempting another revision.`,
    });
    return { handled: false };
  }

  let provider;
  try {
    provider = createAiProvider();
  } catch {
    // No AI provider configured — adaptive recovery requires one; fall
    // back to ordinary failure handling rather than throwing.
    return { handled: false };
  }

  const completedSteps = task.steps.filter((s) => s.status === "COMPLETED");
  const upcomingSteps = task.steps.filter((s) => s.order > failedStep.order && s.status !== "COMPLETED");
  const supersededDescriptions = [failedStep, ...upcomingSteps].map((s) => s.description);

  const context: ReplanContext = {
    taskTitle: task.title,
    objective: task.objective,
    instruction: task.instruction,
    completionCriteria: task.completionCriteria,
    sensitive: task.sensitive,
    completedSteps: completedSteps.map(toReplanStepContext),
    failedStep: {
      ...toReplanStepContext(failedStep),
      alternativeActionKind: failedStep.alternativeActionKind,
      alternativeActionParameters: (failedStep.alternativeActionParameters as Record<string, unknown> | null) ?? null,
    },
    failureReason: failureDetail,
    upcomingSteps: upcomingSteps.map(toReplanStepContext),
    replanCount: task.replanCount,
    maxReplans,
  };

  let proposal;
  try {
    proposal = await runReplanTurn(provider, context);
  } catch (err) {
    await taskService.recordReplan({
      taskId,
      atStepOrder: failedStep.order,
      reason: failureDetail,
      previousSteps: supersededDescriptions,
      newSteps: [],
      accepted: false,
    });
    await activityService.recordSystemEvent({
      type: "WARNING",
      source: "TASK",
      message: `Task "${task.title}": automatic replanning could not get a response (${err instanceof Error ? err.message : "unknown error"}).`,
    });
    return { handled: false };
  }

  const declined = proposal.steps.length === 0 || isSameAsFailedAction(proposal.steps[0], failedStep);
  if (declined) {
    await taskService.recordReplan({
      taskId,
      atStepOrder: failedStep.order,
      reason: failureDetail,
      previousSteps: supersededDescriptions,
      newSteps: [],
      accepted: false,
    });
    await activityService.recordSystemEvent({
      type: "WARNING",
      source: "TASK",
      message:
        proposal.steps.length === 0
          ? `Task "${task.title}": NEXUS found no safe alternative — ${proposal.rationale}`
          : `Task "${task.title}": NEXUS's proposed revision repeated the action that just failed — declining it.`,
    });
    return { handled: false };
  }

  const supersedeNote = `Superseded by adaptive recovery (replan after step ${failedStep.order}): ${failureDetail}`;
  await taskService.supersedeStepsFrom({ taskId, fromOrder: failedStep.order, note: supersedeNote });
  const newSteps = await taskService.appendReplannedSteps({ taskId, sensitive: task.sensitive, steps: proposal.steps });
  await taskService.recordReplan({
    taskId,
    atStepOrder: failedStep.order,
    reason: failureDetail,
    previousSteps: supersededDescriptions,
    newSteps: newSteps.map((s) => s.description),
    accepted: true,
  });
  await activityService.recordSystemEvent({
    type: "INFO",
    source: "TASK",
    message: `Task "${task.title}": plan revised after step ${failedStep.order} — ${proposal.rationale}`,
  });
  return { handled: true };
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
    for (let iteration = 0; iteration < MAX_LOOP_ITERATIONS; iteration++) {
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

      // 2. The step-level (plan-time) approval gate. Never bypassed by
      // replanning — a replanned step goes through this exact same gate.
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
          // A denied approval is NEVER a replanning trigger — it is the
          // user's explicit decision, and no automatic revision may
          // second-guess it.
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

      // Sprint 9 application-context-management gate: before running a
      // step that declares a required application, confirm (and if
      // needed, switch/launch to) that application — never assume it's
      // already focused just because an earlier stage launched it.
      const contextCheck = nextStep.requiredApp ? await ensureRequiredAppActive(nextStep.requiredApp) : null;
      const outcome = contextCheck ?? (await executeStep(nextStep));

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
        await prisma.taskStep.update({
          where: { id: nextStep.id },
          data: { status: "COMPLETED", lastError: null, pendingAgentActionId: null, observation: outcome.observation ?? undefined },
        });
        await activityService.recordSystemEvent({ type: "INFO", source: "TASK", message: `Step ${nextStep.order} of "${task.title}" completed: ${outcome.detail}` });
        continue;
      }

      if (outcome.kind === "UNEXPECTED_STATE") {
        await prisma.taskStep.update({
          where: { id: nextStep.id },
          data: { status: "FAILED", lastError: outcome.detail, observation: outcome.observation ?? undefined },
        });
        await activityService.recordSystemEvent({
          type: "WARNING",
          source: "TASK",
          message: `Step ${nextStep.order} of "${task.title}" observed an unexpected screen state: ${outcome.detail}`,
        });
        const replan = await attemptReplan(taskId, nextStep, outcome.detail, { forceEligible: outcome.forceReplanEligible === true });
        if (replan.handled) continue;
        await markTaskStatus(taskId, "FAILED", `Step ${nextStep.order} ("${nextStep.description}") failed: ${outcome.detail}`);
        await activityService.recordSystemEvent({ type: "ERROR", source: "TASK", message: `Task "${task.title}" failed at step ${nextStep.order}: ${outcome.detail}` });
        return;
      }

      // FAILED
      const actionKind = nextStep.actionKind as TaskStepActionKind;
      const canRetry = outcome.retryable && RETRYABLE_ACTION_KINDS.has(actionKind) && attemptNumber < MAX_STEP_ATTEMPTS;
      await prisma.taskStep.update({
        where: { id: nextStep.id },
        data: { status: canRetry ? "PENDING" : "FAILED", lastError: outcome.detail, pendingAgentActionId: null, observation: outcome.observation ?? undefined },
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

      const replan = await attemptReplan(taskId, nextStep, outcome.detail);
      if (replan.handled) continue;

      await markTaskStatus(taskId, "FAILED", `Step ${nextStep.order} ("${nextStep.description}") failed: ${outcome.detail}`);
      await activityService.recordSystemEvent({ type: "ERROR", source: "TASK", message: `Task "${task.title}" failed at step ${nextStep.order}: ${outcome.detail}` });
      return;
    }

    // Exhausted MAX_LOOP_ITERATIONS without reaching a terminal state —
    // should be unreachable given the bounds above, but never spin
    // forever even if a future change breaks one of those bounds.
    await markTaskStatus(taskId, "FAILED", "NEXUS stopped this task after an unexpectedly long run without reaching a clear outcome.");
    await activityService.recordSystemEvent({
      type: "ERROR",
      source: "TASK",
      message: `Task ${taskId} hit its internal iteration limit — stopped as a safety measure.`,
    });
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
