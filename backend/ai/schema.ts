import { AiInvalidResponseError } from "./errors";
import {
  TASK_STEP_ACTION_CATALOG,
  TASK_STEP_ACTION_KINDS,
  TaskStepActionValidationError,
  validateTaskStepActionParameters,
  type TaskStepActionKind,
} from "../../shared/types/taskOrchestration";
import type { AiResponseSchema } from "./types";

/**
 * The single structured response every NEXUS conversation turn produces.
 *
 * Rather than parsing free-form AI text, every provider call forces a
 * tool/function call matching this schema (see backend/ai/providers/
 * anthropic.ts), and the result is validated again here at runtime
 * before anything is persisted or shown to the user. Schema adherence
 * from the provider is strong but not a guarantee — this module is the
 * actual trust boundary.
 */

export const RESPOND_TOOL_NAME = "respond_to_user";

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
          "task has started or finished, because it has not executed anything.",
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
            items: {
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
                  description:
                    "Omit entirely if this step has no supported, directly executable action (a purely " +
                    "descriptive/informational step) — never invent a kind outside this fixed list. " +
                    Object.values(TASK_STEP_ACTION_CATALOG)
                      .map((def) => `${def.kind}: ${def.description} Parameters: ${def.params.map((p) => `${p.name}${p.required ? "" : "?"}`).join(", ") || "(none)"}.`)
                      .join(" "),
                },
                actionParameters: {
                  type: "object",
                  description: "Parameters for `actionKind`, matching exactly the fields that kind declares. Omit if actionKind is omitted.",
                },
                expectedOutcome: {
                  type: "string",
                  description:
                    "What should be true/visible on screen if this step actually succeeded — required for any " +
                    "important/consequential step so it can be verified rather than assumed. Omit only for a " +
                    "trivial step with nothing meaningful to verify.",
                },
              },
              required: ["description", "requiresApproval"],
            },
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
        },
        required: ["title", "objective", "steps", "requiredResources", "risks", "completionCriteria"],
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
  expectedOutcome: string | null;
}

export interface StructuredPlan {
  title: string;
  objective: string;
  steps: StructuredPlanStep[];
  requiredResources: string[];
  risks: string[];
  completionCriteria: string;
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

function validatePlan(value: unknown): StructuredPlan {
  if (typeof value !== "object" || value === null) {
    throw new AiInvalidResponseError(
      'AI response declared a TASK/SENSITIVE intent but omitted the required "plan" object.',
    );
  }
  const obj = value as Record<string, unknown>;

  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    throw new AiInvalidResponseError('AI response field "plan.steps" must be a non-empty array.');
  }
  const steps = obj.steps.map((step, index): StructuredPlanStep => {
    if (typeof step !== "object" || step === null) {
      throw new AiInvalidResponseError(`AI response field "plan.steps[${index}]" must be an object.`);
    }
    const s = step as Record<string, unknown>;

    let actionKind: TaskStepActionKind | null = null;
    let actionParameters: Record<string, string> | null = null;
    if (s.actionKind !== undefined && s.actionKind !== null) {
      if (typeof s.actionKind !== "string") {
        throw new AiInvalidResponseError(`AI response field "plan.steps[${index}].actionKind" must be a string.`);
      }
      const rawParameters =
        typeof s.actionParameters === "object" && s.actionParameters !== null
          ? (s.actionParameters as Record<string, unknown>)
          : {};
      try {
        actionParameters = validateTaskStepActionParameters(s.actionKind, rawParameters);
        actionKind = s.actionKind as TaskStepActionKind;
      } catch (err) {
        if (err instanceof TaskStepActionValidationError) {
          throw new AiInvalidResponseError(`AI response field "plan.steps[${index}]": ${err.message}`);
        }
        throw err;
      }
    }

    return {
      description: requireString(s.description, `plan.steps[${index}].description`),
      requiresApproval: typeof s.requiresApproval === "boolean" ? s.requiresApproval : false,
      actionKind,
      actionParameters,
      expectedOutcome: typeof s.expectedOutcome === "string" && s.expectedOutcome.trim() ? s.expectedOutcome : null,
    };
  });

  return {
    title: requireString(obj.title, "plan.title"),
    objective: requireString(obj.objective, "plan.objective"),
    steps,
    requiredResources: requireStringArray(obj.requiredResources, "plan.requiredResources"),
    risks: requireStringArray(obj.risks, "plan.risks"),
    completionCriteria: requireString(obj.completionCriteria, "plan.completionCriteria"),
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
