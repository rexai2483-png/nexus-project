/**
 * Shared types for multi-step task orchestration (Sprint 6).
 *
 * This is the layer that connects an AI-proposed, ordered task plan
 * (backend/ai/schema.ts's `StructuredPlan`) to real execution. It does
 * NOT introduce a new execution mechanism of its own — every
 * `TaskStepActionKind` below compiles down to one or more calls to the
 * EXISTING, already-validated, already-approval-gated entry points:
 * `backend/agent/agentManager.ts#submitAction` and
 * `backend/services/visionInteractionService.ts#executeVisionAction`.
 * See backend/services/taskOrchestratorService.ts for where that
 * actually happens.
 *
 * `TASK_STEP_ACTION_CATALOG` is the single fixed vocabulary the AI
 * planner is allowed to propose — "do not invent unsupported actions."
 * Both the AI-response validator (backend/ai/schema.ts) and the
 * orchestrator import this one list, so the two can never drift apart.
 */

export type TaskStepActionKind =
  | "LAUNCH_APP"
  | "TYPE_TEXT"
  | "SEND_SHORTCUT"
  | "SAVE_FILE_AS"
  | "VISION_CLICK"
  | "VERIFY_SCREEN_CONTAINS";

export type TaskStepActionParamFieldType = "string";

export interface TaskStepActionParamField {
  name: string;
  type: TaskStepActionParamFieldType;
  required: boolean;
  description: string;
  /** When set, the value must be one of these exact strings. */
  enumValues?: string[];
}

export interface TaskStepActionDefinition {
  kind: TaskStepActionKind;
  label: string;
  description: string;
  params: TaskStepActionParamField[];
}

/**
 * Every field here is deliberately a plain string — there is no
 * legitimate reason for a task step's parameters to need a number or a
 * nested object, and keeping the shape this narrow makes
 * `validateTaskStepActionParameters` simple enough to audit at a glance.
 */
export const TASK_STEP_ACTION_CATALOG: Record<TaskStepActionKind, TaskStepActionDefinition> = {
  LAUNCH_APP: {
    kind: "LAUNCH_APP",
    label: "Launch application",
    description: "Launches an approved application (see shared/types/agentApprovedApps.ts).",
    params: [{ name: "appId", type: "string", required: true, description: 'Approved application id, e.g. "notepad".' }],
  },
  TYPE_TEXT: {
    kind: "TYPE_TEXT",
    label: "Type text",
    description: "Types text at the current input focus in the active window.",
    params: [{ name: "text", type: "string", required: true, description: "The exact text to type." }],
  },
  SEND_SHORTCUT: {
    kind: "SEND_SHORTCUT",
    label: "Send keyboard shortcut",
    description: "Sends one approved shortcut/navigation key (see shared/types/agentApprovedApps.ts).",
    params: [{ name: "shortcut", type: "string", required: true, description: 'Approved shortcut id, e.g. "save", "enter", "tab".' }],
  },
  SAVE_FILE_AS: {
    kind: "SAVE_FILE_AS",
    label: "Save file as",
    description:
      "Opens the active application's Save dialog (Ctrl+S), types a full path into the filename field, and confirms — " +
      "the standard Windows trick for navigating a Save dialog straight to a folder without clicking through the folder tree.",
    params: [
      { name: "fileName", type: "string", required: true, description: 'File name including extension, e.g. "project-update.txt".' },
      {
        name: "location",
        type: "string",
        required: true,
        description: "Which well-known user folder to save into.",
        enumValues: ["Desktop", "Documents"],
      },
    ],
  },
  VISION_CLICK: {
    kind: "VISION_CLICK",
    label: "Vision-guided click",
    description:
      "Captures and analyzes the current screen, finds a detected element whose label matches the hint, and clicks it — " +
      "reuses Sprint 5's observe-act-verify vision interaction, never a remembered/stale coordinate.",
    params: [{ name: "targetLabelHint", type: "string", required: true, description: 'Text expected to appear in the target element\'s label, e.g. "Save" or "File".' }],
  },
  VERIFY_SCREEN_CONTAINS: {
    kind: "VERIFY_SCREEN_CONTAINS",
    label: "Verify screen shows",
    description:
      "Captures the current screen and checks whether the active window title or detected on-screen text contains the " +
      "expected text — the mechanism for 'confirm that X is visible/true' steps.",
    params: [{ name: "expectedText", type: "string", required: true, description: "Text that should be visible on screen if this step's outcome is true." }],
  },
};

export const TASK_STEP_ACTION_KINDS: TaskStepActionKind[] = Object.keys(
  TASK_STEP_ACTION_CATALOG,
) as TaskStepActionKind[];

/**
 * Sprint 8 adaptive recovery defaults. `DEFAULT_MAX_REPLANS` is the
 * per-task budget `taskService.createTaskFromPlan` persists onto a new
 * Task (overridable per task via `Task.maxReplans`); `MAX_REPLAN_LIMIT`
 * is a hard ceiling nothing may configure above, so a misconfigured task
 * can never cause unbounded automatic replanning. Both live here (not
 * buried in the orchestrator) so they're part of the same auditable,
 * shared vocabulary as the action catalog above.
 */
export const DEFAULT_MAX_REPLANS = 2;
export const MAX_REPLAN_LIMIT = 5;

/** Action kinds whose failure Sprint 8's adaptive-recovery pass is
 * allowed to ask the AI to revise the remaining plan for. Deliberately a
 * narrow subset: every kind here is read-only or safely re-issuable
 * (launching an app again, re-finding a target, re-checking the screen)
 * — never SAVE_FILE_AS (a multi-part, side-effecting composite we must
 * not blindly re-attempt differently), TYPE_TEXT, or SEND_SHORTCUT
 * (nothing about "try a different app" helps a typing/shortcut failure
 * anyway). This is the actual enforcement of "never automatically repeat
 * a destructive action" at the replanning boundary, not just a policy
 * described in a comment elsewhere. */
export const REPLAN_ELIGIBLE_ACTION_KINDS: ReadonlySet<TaskStepActionKind> = new Set([
  "LAUNCH_APP",
  "VISION_CLICK",
  "VERIFY_SCREEN_CONTAINS",
]);

export interface TaskStepSummary {
  status: string;
  actionKind: string | null;
  lastError: string | null;
}

/**
 * Sprint 8 completion intelligence: a pure function (no I/O, easy to
 * unit test) that turns a finished task's steps into (a) a human-
 * readable report of what actually happened and (b) whether NEXUS
 * independently verified the requested outcome, as opposed to merely
 * having issued every step's action. `SAVE_FILE_AS` and
 * `VERIFY_SCREEN_CONTAINS` are the two action kinds whose own handler
 * (see taskOrchestratorService.ts) never marks a step COMPLETED without
 * first checking the resulting screen — so "at least one such step
 * reached COMPLETED" is the real, checkable signal that something
 * claimed-done was actually confirmed, not just attempted. A plan that
 * never made a verifiable claim in the first place (e.g. "open
 * Calculator and tell me the result") has nothing to contradict, so it
 * is reported as verified too — this function only ever downgrades
 * `fullyVerified` when a verifiable claim existed and nothing confirmed
 * it, never invents a verification that didn't happen.
 */
export function summarizeTaskSteps(
  steps: TaskStepSummary[],
  replanCount: number,
): { completionSummary: string; fullyVerified: boolean } {
  const completed = steps.filter((s) => s.status === "COMPLETED");
  const superseded = steps.filter((s) => s.status === "SKIPPED" && (s.lastError ?? "").startsWith("Superseded by adaptive recovery"));
  const skippedInformational = steps.filter((s) => s.status === "SKIPPED" && !superseded.includes(s));
  const failed = steps.filter((s) => s.status === "FAILED");

  const verifyingKinds: ReadonlySet<string> = new Set(["SAVE_FILE_AS", "VERIFY_SCREEN_CONTAINS"]);
  const hadVerifiableClaim = steps.some((s) => s.actionKind !== null && verifyingKinds.has(s.actionKind));
  const verifiedSucceeded = completed.some((s) => s.actionKind !== null && verifyingKinds.has(s.actionKind));
  const fullyVerified = !hadVerifiableClaim || verifiedSucceeded;

  const lines: string[] = [];
  lines.push(`${completed.length} of ${steps.length} step(s) completed.`);
  if (failed.length > 0) lines.push(`${failed.length} step(s) failed.`);
  if (skippedInformational.length > 0) {
    lines.push(`${skippedInformational.length} step(s) had no supported action and were skipped.`);
  }
  if (superseded.length > 0) {
    lines.push(`${superseded.length} step(s) were superseded by automatic plan revisions.`);
  }
  if (replanCount > 0) {
    lines.push(`The plan was automatically revised ${replanCount} time(s) during execution.`);
  }
  if (hadVerifiableClaim) {
    lines.push(
      fullyVerified
        ? "NEXUS independently verified the requested outcome (a file or on-screen check actually passed)."
        : "NEXUS could not independently verify the requested outcome — do not treat this as confirmed.",
    );
  } else {
    lines.push(
      "This task had nothing independently verifiable on screen or disk — completion reflects that every action was issued and reported success, not an independent confirmation.",
    );
  }

  return { completionSummary: lines.join(" "), fullyVerified };
}

export class TaskStepActionValidationError extends Error {}

/**
 * Validates a proposed `(actionKind, parameters)` pair against the fixed
 * catalog above: rejects an unknown kind, a missing required field, a
 * non-string value, or any parameter not declared for that kind (no
 * silently-ignored extra fields) — this is the actual enforcement of
 * "do not invent unsupported actions," not just documentation of intent.
 */
export function validateTaskStepActionParameters(
  kind: string,
  parameters: Record<string, unknown>,
): Record<string, string> {
  const definition = TASK_STEP_ACTION_CATALOG[kind as TaskStepActionKind];
  if (!definition) {
    throw new TaskStepActionValidationError(
      `"${kind}" is not a supported task step action. Supported kinds: ${TASK_STEP_ACTION_KINDS.join(", ")}.`,
    );
  }

  const allowedNames = new Set(definition.params.map((field) => field.name));
  for (const key of Object.keys(parameters)) {
    if (!allowedNames.has(key)) {
      throw new TaskStepActionValidationError(`"${kind}" does not accept a parameter named "${key}".`);
    }
  }

  const result: Record<string, string> = {};
  for (const field of definition.params) {
    const value = parameters[field.name];
    if (value === undefined || value === null || value === "") {
      if (field.required) {
        throw new TaskStepActionValidationError(`"${kind}" requires a non-empty "${field.name}" parameter.`);
      }
      continue;
    }
    if (typeof value !== "string") {
      throw new TaskStepActionValidationError(`"${kind}" parameter "${field.name}" must be a string.`);
    }
    if (field.enumValues && !field.enumValues.includes(value)) {
      throw new TaskStepActionValidationError(
        `"${kind}" parameter "${field.name}" must be one of ${field.enumValues.join(", ")}, got "${value}".`,
      );
    }
    result[field.name] = value;
  }

  return result;
}
