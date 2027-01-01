import { AiInvalidResponseError } from "./errors";
import {
  TASK_STEP_ACTION_CATALOG,
  TASK_STEP_ACTION_KINDS,
  TaskStepActionValidationError,
  validateTaskStepActionParameters,
  type TaskStepActionKind,
} from "../../shared/types/taskOrchestration";
import { APPROVED_APPLICATIONS } from "../../shared/types/agentApprovedApps";
import type { AiResponseSchema } from "./types";

const APPROVED_APP_IDS = APPROVED_APPLICATIONS.map((app) => app.id);

/**
 * The single structured response every NEXUS conversation turn produces.
 *
 * Rather than parsing free-form AI text, every provider call forces a
 * tool/function call matching this schema (see backend/ai/providers/
 * anthropic.ts), and the result is validated again here at runtime
 * before anything is persisted or shown to the user. Schema adherence
 * from the provider is strong but not a guarantee — this module is the
 * actual trust boundary.
 *
 * Sprint 8 extends this with explicit, structural "objective
 * understanding": every plan step may declare a pre-approved
 * `alternativeActionKind` fallback (considered only by Sprint 8's
 * adaptive-recovery pass in taskOrchestratorService.ts, never executed
 * directly), and every plan carries `assumptions` — things the AI filled
 * in itself rather than being told, surfaced separately on the dashboard
 * so an assumption is never presented as an instruction. The same
 * step-schema/validation this file builds is reused, unchanged, by
 * backend/ai/replanEngine.ts for mid-execution plan revisions — there is
 * exactly one vocabulary for "what a step can be," never two.
 *
 * Sprint 9 extends the same step shape with `stage` (a short label
 * grouping steps into a coordinated workflow phase, e.g. "Extract the
 * total" / "Compose the report") and `requiredApp` (which approved
 * application must be focused before this step runs — the orchestrator
 * checks and, if necessary, switches to it automatically; see
 * taskOrchestratorService.ts#ensureRequiredAppActive). The plan itself
 * gains `deliverables`: the concrete artifacts NEXUS expects to exist
 * once the whole workflow finishes.
 */

export const RESPOND_TOOL_NAME = "respond_to_user";

/** One JSON-Schema property definition for a single plan step — shared, unmodified, between the initial plan (`RESPOND_SCHEMA`) and a later replan (`backend/ai/replanEngine.ts`'s `REPLAN_SCHEMA`) so there is exactly one place that declares what a step can look like. */
export function buildStepItemSchema(): Record<string, unknown> {
  const actionKindDescription =
    "Omit entirely if this step has no supported, directly executable action (a purely descriptive/informational " +
    "step) — never invent a kind outside this fixed list. " +
    Object.values(TASK_STEP_ACTION_CATALOG)
      .map((def) => `${def.kind}: ${def.description} Parameters: ${def.params.map((p) => `${p.name}${p.required ? "" : "?"}`).join(", ") || "(none)"}.`)
      .join(" ");

  return {
    type: "object",
    properties: {
      description: { type: "string" },
      requiresApproval: {
        type: "boolean",
        description: "True if this specific step should require explicit user approval before NEXUS may ever act on it.",
      },
      actionKind: {
        type: "string",
        enum: TASK_STEP_ACTION_KINDS,
        description: actionKindDescription,
      },
      actionParameters: {
        type: "object",
        description: "Parameters for `actionKind`, matching exactly the fields that kind declares. Omit if actionKind is omitted.",
      },
      alternativeActionKind: {
        type: "string",
        enum: TASK_STEP_ACTION_KINDS,
        description:
          "Optional pre-approved fallback from the SAME fixed list, for when the primary action's target may not be " +
          "available (e.g. a different approved application). Only ever considered automatically if the primary " +
          "action is observed to fail in a way that makes it non-viable — never invent one outside this fixed list, " +
          "and omit entirely if no sensible fallback exists.",
      },
      alternativeActionParameters: {
        type: "object",
        description: "Parameters for `alternativeActionKind`, matching exactly the fields that kind declares. Omit if alternativeActionKind is omitted.",
      },
      expectedOutcome: {
        type: "string",
        description:
          "What should be true/visible on screen if this step actually succeeded — required for any step whose " +
          "outcome actually matters (not purely cosmetic), so it can be verified rather than assumed. Omit only for " +
          "a trivial step with nothing meaningful to verify.",
      },
      stage: {
        type: "string",
        description:
          "A short label grouping this step with others into one coordinated workflow phase, e.g. \"Extract the " +
          "total\" or \"Compose the report\" — give consecutive steps in the same phase the EXACT SAME stage label " +
          "so the dashboard can group them. Omit for a single-stage task.",
      },
      requiredApp: {
        type: "string",
        enum: APPROVED_APP_IDS,
        description:
          "Which approved application must be focused before this step runs, if it matters (e.g. a TYPE_TEXT, " +
          "SEND_SHORTCUT, or VISION_CLICK step that depends on a specific app being active). NEXUS will switch to " +
          "it automatically if something else is focused — you do not need a separate ACTIVATE_APP step before " +
          "every such step, only when the workflow is deliberately moving to a new application for the first time " +
          "in a stage. Omit when any currently-active window is fine.",
      },
    },
    required: ["description", "requiresApproval"],
  };
}

export const RESPOND_SCHEMA: AiResponseSchema = {
  name: RESPOND_TOOL_NAME,
  description:
    "Respond to the user's latest message in an ongoing NEXUS conversation. " +
    "Always classify the message and always provide a reply. Only include " +
    "`plan` when intent is TASK or SENSITIVE.",
  schema: {
    type: "object",
    properties: {
      intent: {
        type: "string",
        enum: ["CONVERSATION", "TASK", "CLARIFICATION", "SENSITIVE"],
        description:
          "CONVERSATION: general chat, no computer action requested. " +
          "TASK: a concrete computer task the user wants carried out. " +
          "CLARIFICATION: the request is ambiguous and must be clarified before it can be planned. " +
          "SENSITIVE: a computer task that touches something risky (deleting data, sending " +
          "messages/payments, security/account settings, irreversible actions, etc.).",
      },
      reply: {
        type: "string",
        description:
          "What NEXUS says back to the user. For TASK/SENSITIVE this must explain, in plain " +
          "language, what NEXUS intends to do BEFORE any of it happens — NEXUS never implies the " +
          "task has started or finished, because it has not executed anything. For CLARIFICATION, " +
          "this must ask a specific, short question naming exactly what information is missing.",
      },
      plan: {
        type: "object",
        description: "Required when intent is TASK or SENSITIVE; omitted otherwise.",
        properties: {
          title: { type: "string", description: "Short task title, under 80 characters." },
          objective: { type: "string", description: "One or two sentences: what success looks like." },
          steps: {
            type: "array",
            minItems: 1,
            items: buildStepItemSchema(),
          },
          requiredResources: {
            type: "array",
            items: { type: "string" },
            description: "Applications, accounts, files, or other resources the task needs.",
          },
          risks: {
            type: "array",
            items: { type: "string" },
            description: "Concrete risks or things that could go wrong. Empty array if genuinely none.",
          },
          completionCriteria: {
            type: "string",
            description: "How NEXUS (or the user) would know the task is actually complete.",
          },
          assumptions: {
            type: "array",
            items: { type: "string" },
            description:
              "Things YOU filled in or assumed because the user didn't specify them (e.g. a generic placeholder " +
              "used in place of unspecified content, a default save location) — never fabricate specific facts " +
              "(names, numbers, project details) the user never gave you; write a generic placeholder instead and " +
              "list that choice here. Empty array only when the request left genuinely nothing to assume.",
          },
          deliverables: {
            type: "array",
            items: { type: "string" },
            description:
              "The concrete artifacts/outcomes that will exist once this workflow finishes, e.g. " +
              "\"project-update.txt saved to Desktop\" or \"Reports folder reorganized by file type\" — one entry " +
              "per distinct deliverable. Empty array only for a task that produces no lasting artifact (e.g. a " +
              "pure status check).",
          },
        },
        required: ["title", "objective", "steps", "requiredResources", "risks", "completionCriteria", "assumptions", "deliverables"],
      },
    },
    required: ["intent", "reply"],
  },
};

export type StructuredIntent = "CONVERSATION" | "TASK" | "CLARIFICATION" | "SENSITIVE";

export interface StructuredPlanStep {
  description: string;
  requiresApproval: boolean;
  /** One of shared/types/taskOrchestration.ts's TaskStepActionKind, or null for a purely descriptive step. */
  actionKind: TaskStepActionKind | null;
  actionParameters: Record<string, string> | null;
  /** Sprint 8: a pre-approved fallback action kind, or null if none was proposed. */
  alternativeActionKind: TaskStepActionKind | null;
  alternativeActionParameters: Record<string, string> | null;
  expectedOutcome: string | null;
  /** Sprint 9: a short label grouping this step with others into one workflow stage, or null for an ungrouped/single-stage task. */
  stage: string | null;
  /** Sprint 9: the approved appId that must be focused before this step runs, or null when any active window is fine. */
  requiredApp: string | null;
}

export interface StructuredPlan {
  title: string;
  objective: string;
  steps: StructuredPlanStep[];
  requiredResources: string[];
  risks: string[];
  completionCriteria: string;
  /** Sprint 8: things the AI assumed/filled in rather than being told — see buildStepItemSchema's doc above. */
  assumptions: string[];
  /** Sprint 9: the concrete artifacts/outcomes this workflow is expected to produce. */
  deliverables: string[];
}

export interface StructuredAiResponse {
  intent: StructuredIntent;
  reply: string;
  plan?: StructuredPlan;
}

const VALID_INTENTS: StructuredIntent[] = ["CONVERSATION", "TASK", "CLARIFICATION", "SENSITIVE"];

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AiInvalidResponseError(`AI response field "${field}" must be a non-empty string.`);
  }
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new AiInvalidResponseError(`AI response field "${field}" must be an array of strings.`);
  }
  return value;
}

/**
 * Validates one step object against the fixed action catalog — shared by
 * the initial plan validator below and backend/ai/replanEngine.ts, so a
 * proposed step is held to the exact same standard whether it came from
 * the first plan or a later revision.
 */
function validateStepObject(step: unknown, fieldPrefix: string): StructuredPlanStep {
  if (typeof step !== "object" || step === null) {
    throw new AiInvalidResponseError(`AI response field "${fieldPrefix}" must be an object.`);
  }
  const s = step as Record<string, unknown>;

  function readAction(kindField: string, paramsField: string): { kind: TaskStepActionKind | null; parameters: Record<string, string> | null } {
    const rawKind = s[kindField];
    if (rawKind === undefined || rawKind === null) {
      return { kind: null, parameters: null };
    }
    if (typeof rawKind !== "string") {
      throw new AiInvalidResponseError(`AI response field "${fieldPrefix}.${kindField}" must be a string.`);
    }
    const rawParameters =
      typeof s[paramsField] === "object" && s[paramsField] !== null ? (s[paramsField] as Record<string, unknown>) : {};
    try {
      const parameters = validateTaskStepActionParameters(rawKind, rawParameters);
      return { kind: rawKind as TaskStepActionKind, parameters };
    } catch (err) {
      if (err instanceof TaskStepActionValidationError) {
        throw new AiInvalidResponseError(`AI response field "${fieldPrefix}": ${err.message}`);
      }
      throw err;
    }
  }

  const primary = readAction("actionKind", "actionParameters");
  const alternative = readAction("alternativeActionKind", "alternativeActionParameters");

  let requiredApp: string | null = null;
  if (s.requiredApp !== undefined && s.requiredApp !== null) {
    if (typeof s.requiredApp !== "string") {
      throw new AiInvalidResponseError(`AI response field "${fieldPrefix}.requiredApp" must be a string.`);
    }
    if (!APPROVED_APP_IDS.includes(s.requiredApp)) {
      throw new AiInvalidResponseError(
        `AI response field "${fieldPrefix}.requiredApp" must be one of ${APPROVED_APP_IDS.join(", ")}, got "${s.requiredApp}".`,
      );
    }
    requiredApp = s.requiredApp;
  }

  return {
    description: requireString(s.description, `${fieldPrefix}.description`),
    requiresApproval: typeof s.requiresApproval === "boolean" ? s.requiresApproval : false,
    actionKind: primary.kind,
    actionParameters: primary.parameters,
    alternativeActionKind: alternative.kind,
    alternativeActionParameters: alternative.parameters,
    expectedOutcome: typeof s.expectedOutcome === "string" && s.expectedOutcome.trim() ? s.expectedOutcome : null,
    stage: typeof s.stage === "string" && s.stage.trim() ? s.stage.trim() : null,
    requiredApp,
  };
}

/**
 * Validates an array of proposed steps. `requireNonEmpty` is true for a
 * brand-new plan (a task must have at least one step) and false for a
 * replan proposal (an empty array is how the AI explicitly says "no safe
 * alternative exists" — see backend/ai/replanEngine.ts).
 */
export function validateStepsArray(value: unknown, fieldPrefix: string, options: { requireNonEmpty: boolean }): StructuredPlanStep[] {
  if (!Array.isArray(value)) {
    throw new AiInvalidResponseError(`AI response field "${fieldPrefix}" must be an array.`);
  }
  if (options.requireNonEmpty && value.length === 0) {
    throw new AiInvalidResponseError(`AI response field "${fieldPrefix}" must be a non-empty array.`);
  }
  return value.map((step, index) => validateStepObject(step, `${fieldPrefix}[${index}]`));
}

function validatePlan(value: unknown): StructuredPlan {
  if (typeof value !== "object" || value === null) {
    throw new AiInvalidResponseError(
      'AI response declared a TASK/SENSITIVE intent but omitted the required "plan" object.',
    );
  }
  const obj = value as Record<string, unknown>;

  const steps = validateStepsArray(obj.steps, "plan.steps", { requireNonEmpty: true });

  return {
    title: requireString(obj.title, "plan.title"),
    objective: requireString(obj.objective, "plan.objective"),
    steps,
    requiredResources: requireStringArray(obj.requiredResources, "plan.requiredResources"),
    risks: requireStringArray(obj.risks, "plan.risks"),
    completionCriteria: requireString(obj.completionCriteria, "plan.completionCriteria"),
    // Tolerate an omitted/malformed `assumptions`/`deliverables` as
    // "none declared" rather than failing the whole plan over it —
    // unlike the other plan fields, a missing transparency list is a
    // recoverable gap, not a structurally invalid plan.
    assumptions: Array.isArray(obj.assumptions) ? obj.assumptions.filter((item): item is string => typeof item === "string") : [],
    deliverables: Array.isArray(obj.deliverables) ? obj.deliverables.filter((item): item is string => typeof item === "string") : [],
  };
}

/** Validates the parsed tool-call payload. Throws AiInvalidResponseError on any shape mismatch. */
export function validateStructuredResponse(data: unknown): StructuredAiResponse {
  if (typeof data !== "object" || data === null) {
    throw new AiInvalidResponseError("AI response was not a JSON object.");
  }
  const obj = data as Record<string, unknown>;

  const intent = obj.intent;
  if (typeof intent !== "string" || !VALID_INTENTS.includes(intent as StructuredIntent)) {
    throw new AiInvalidResponseError(
      `AI response field "intent" must be one of ${VALID_INTENTS.join(", ")}.`,
    );
  }
  const reply = requireString(obj.reply, "reply");

  const needsPlan = intent === "TASK" || intent === "SENSITIVE";
  const plan = needsPlan ? validatePlan(obj.plan) : undefined;

  return { intent: intent as StructuredIntent, reply, plan };
}
