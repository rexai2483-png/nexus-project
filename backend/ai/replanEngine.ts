import { AiInvalidResponseError, toAiError } from "./errors";
import { buildStepItemSchema, validateStepsArray, type StructuredPlanStep } from "./schema";
import { buildReplanSystemPrompt } from "./systemPrompt";
import type { AiMessage, AiProvider, AiResponseSchema } from "./types";

/**
 * Sprint 8 adaptive recovery's "ask the AI to revise the remaining plan"
 * step. This is deliberately a sibling of backend/ai/conversationEngine.ts
 * — same provider abstraction (`AiProvider`), same forced-tool-call
 * pattern, same "validate the result ourselves, retry once on a shape
 * mismatch" policy — NOT a second orchestrator or a second way to reach
 * the AI provider. The only caller is
 * backend/services/taskOrchestratorService.ts#attemptReplan, which
 * decides whether to invoke this at all (never on its own, only after an
 * observed failure on a replan-eligible step) and is solely responsible
 * for ever turning the result into real TaskStep rows.
 */

const MAX_VALIDATION_ATTEMPTS = 2;
const REPLAN_TOOL_NAME = "propose_plan_revision";

export const REPLAN_SCHEMA: AiResponseSchema = {
  name: REPLAN_TOOL_NAME,
  description:
    "Propose a revised set of remaining steps for a NEXUS task after one of its steps could not proceed as planned. " +
    "Return an EMPTY `steps` array if no safe, genuinely different alternative exists — that is the correct way to " +
    "say so, not an error.",
  schema: {
    type: "object",
    properties: {
      rationale: {
        type: "string",
        description:
          "Brief explanation of why this revision is safe and actually addresses the failure (or, if `steps` is " +
          "empty, why no safe alternative exists).",
      },
      steps: {
        type: "array",
        description:
          "The steps that should replace everything from the failed step onward. Must be genuinely different from " +
          "what already failed (never propose the exact same action with the exact same parameters) — use " +
          "`alternativeActionKind` on the failed step as a strong hint if one was declared. Use an empty array if " +
          "nothing safe and different is available.",
        items: buildStepItemSchema(),
      },
    },
    required: ["rationale", "steps"],
  },
};

export interface ReplanStepContext {
  description: string;
  actionKind: string | null;
  actionParameters: Record<string, unknown> | null;
}

export interface ReplanContext {
  taskTitle: string;
  objective: string | null;
  instruction: string | null;
  completionCriteria: string | null;
  sensitive: boolean;
  /** Steps that already completed successfully — context only; replanning never touches these. */
  completedSteps: ReplanStepContext[];
  /** The step that could not proceed, including any pre-declared fallback the original plan proposed for it. */
  failedStep: ReplanStepContext & { alternativeActionKind: string | null; alternativeActionParameters: Record<string, unknown> | null };
  /** What NEXUS actually observed that makes the failed step non-viable. */
  failureReason: string;
  /** The steps that were about to run next before the failure — about to be superseded, shown only for context. */
  upcomingSteps: ReplanStepContext[];
  /** How many automatic revisions this task has already gone through. */
  replanCount: number;
  maxReplans: number;
}

export interface ReplanProposal {
  rationale: string;
  steps: StructuredPlanStep[];
}

function describeStep(step: ReplanStepContext): string {
  const action = step.actionKind ? ` [${step.actionKind}${step.actionParameters ? ` ${JSON.stringify(step.actionParameters)}` : ""}]` : " [no supported action]";
  return `- ${step.description}${action}`;
}

function buildReplanUserMessage(context: ReplanContext): string {
  const lines = [
    `Task: "${context.taskTitle}"`,
    context.objective ? `Objective: ${context.objective}` : null,
    context.instruction ? `Original user instruction: "${context.instruction}"` : null,
    context.completionCriteria ? `Completion criteria: ${context.completionCriteria}` : null,
    context.sensitive ? "This task was classified SENSITIVE — every step needs approval regardless of what you propose." : null,
    "",
    `This task has already been automatically revised ${context.replanCount} of a maximum ${context.maxReplans} time(s).`,
    "",
    "Steps already completed (do not repeat or undo these):",
    ...(context.completedSteps.length > 0 ? context.completedSteps.map(describeStep) : ["(none yet)"]),
    "",
    "The step that just failed:",
    describeStep(context.failedStep),
    context.failedStep.alternativeActionKind
      ? `A fallback was pre-declared for this step: [${context.failedStep.alternativeActionKind}${
          context.failedStep.alternativeActionParameters ? ` ${JSON.stringify(context.failedStep.alternativeActionParameters)}` : ""
        }] — consider it, but only propose it if it genuinely addresses the observed failure.`
      : null,
    `What NEXUS observed: ${context.failureReason}`,
    "",
    "Steps that were about to run next (about to be replaced — for context only):",
    ...(context.upcomingSteps.length > 0 ? context.upcomingSteps.map(describeStep) : ["(none — the failed step was the last one)"]),
    "",
    "Propose the steps that should now run instead of the failed step and everything after it, or an empty list if " +
      "there is no safe, genuinely different alternative.",
  ].filter((line): line is string => line !== null);

  return lines.join("\n");
}

/** Validates the parsed tool-call payload for a replan proposal. */
export function validateReplanResponse(data: unknown): ReplanProposal {
  if (typeof data !== "object" || data === null) {
    throw new AiInvalidResponseError("AI replan response was not a JSON object.");
  }
  const obj = data as Record<string, unknown>;
  if (typeof obj.rationale !== "string" || obj.rationale.trim().length === 0) {
    throw new AiInvalidResponseError('AI replan response field "rationale" must be a non-empty string.');
  }
  const steps = validateStepsArray(obj.steps, "steps", { requireNonEmpty: false });
  return { rationale: obj.rationale, steps };
}

/**
 * Asks the AI to revise a task's remaining plan. Mirrors
 * conversationEngine.runConversationTurn's retry-once-on-invalid-shape
 * policy. Throws (never silently returns an empty proposal) on a
 * provider/validation failure — the caller treats "could not get a
 * revision at all" distinctly from "the AI explicitly proposed no
 * alternative" (an empty, successfully-validated `steps` array).
 */
export async function runReplanTurn(provider: AiProvider, context: ReplanContext): Promise<ReplanProposal> {
  const system = buildReplanSystemPrompt();
  const messages: AiMessage[] = [{ role: "user", content: buildReplanUserMessage(context) }];
  let lastValidationError: AiInvalidResponseError | null = null;

  for (let attempt = 1; attempt <= MAX_VALIDATION_ATTEMPTS; attempt++) {
    const result = await provider.chat<unknown>({
      system,
      messages,
      responseSchema: REPLAN_SCHEMA,
    });

    try {
      return validateReplanResponse(result.parsed);
    } catch (err) {
      const aiErr = toAiError(err);
      if (!(aiErr instanceof AiInvalidResponseError)) throw aiErr;
      lastValidationError = aiErr;
      messages.push({
        role: "user",
        content:
          `[system note: your previous response did not match the required format — ${aiErr.message} ` +
          "Call the tool again with a corrected, fully valid response.]",
      });
    }
  }

  throw lastValidationError ?? new AiInvalidResponseError("The AI provider returned a malformed replan response.");
}
