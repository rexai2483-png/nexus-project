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
