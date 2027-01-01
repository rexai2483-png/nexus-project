import { describe, expect, it } from "vitest";
import { validateStructuredResponse, validateStepsArray } from "./schema";
import { AiInvalidResponseError } from "./errors";

/**
 * Sprint 8 "Objective understanding" + "Planning" tests. Pure validation
 * logic, zero I/O — these exercise the exact trust boundary
 * backend/ai/conversationEngine.ts relies on: whatever a provider
 * returns, this is what actually decides if it's usable.
 */

function minimalPlan(overrides: Record<string, unknown> = {}) {
  return {
    title: "Write and save a project update",
    objective: "A short project update is saved to the Desktop.",
    steps: [
      { description: "Launch Notepad.", requiresApproval: false, actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } },
      { description: "Type the update.", requiresApproval: false, actionKind: "TYPE_TEXT", actionParameters: { text: "Weekly update: on track." } },
      { description: "Save it to the Desktop.", requiresApproval: false, actionKind: "SAVE_FILE_AS", actionParameters: { fileName: "update.txt", location: "Desktop" } },
    ],
    requiredResources: ["Notepad"],
    risks: ["Overwrites an existing file with the same name."],
    completionCriteria: "The file is visible in the window title after saving.",
    assumptions: ["No specific project content was given — a generic placeholder update was used."],
    ...overrides,
  };
}

describe("validateStructuredResponse — objective understanding", () => {
  it("accepts a simple single-step TASK instruction", () => {
    const result = validateStructuredResponse({
      intent: "TASK",
      reply: "I'll take a screenshot for you.",
      plan: {
        title: "Take a screenshot",
        objective: "A screenshot is captured.",
        steps: [{ description: "Capture the screen.", requiresApproval: false, actionKind: "VERIFY_SCREEN_CONTAINS", actionParameters: { expectedText: "Desktop" } }],
        requiredResources: [],
        risks: [],
        completionCriteria: "A capture exists.",
        assumptions: [],
      },
    });
    expect(result.intent).toBe("TASK");
    expect(result.plan?.steps).toHaveLength(1);
    expect(result.plan?.assumptions).toEqual([]);
  });

  it("accepts a multi-step instruction and preserves step order and per-step action kinds", () => {
    const result = validateStructuredResponse({ intent: "TASK", reply: "Here's the plan.", plan: minimalPlan() });
    expect(result.plan?.steps.map((s) => s.actionKind)).toEqual(["LAUNCH_APP", "TYPE_TEXT", "SAVE_FILE_AS"]);
    expect(result.plan?.assumptions).toContain("No specific project content was given — a generic placeholder update was used.");
  });

  it("distinguishes instructions from assumptions — defaults to an empty list rather than failing when the model omits it", () => {
    const plan = minimalPlan();
    delete (plan as Record<string, unknown>).assumptions;
    const result = validateStructuredResponse({ intent: "TASK", reply: "Here's the plan.", plan });
    expect(result.plan?.assumptions).toEqual([]);
  });

  it("accepts an ambiguous instruction classified as CLARIFICATION, with no plan required", () => {
    const result = validateStructuredResponse({
      intent: "CLARIFICATION",
      reply: "Which folder would you like me to organize — Downloads or Documents?",
    });
    expect(result.intent).toBe("CLARIFICATION");
    expect(result.plan).toBeUndefined();
  });

  it("requires a plan when intent is CLARIFICATION-adjacent TASK/SENSITIVE but omitted", () => {
    expect(() => validateStructuredResponse({ intent: "TASK", reply: "Sure." })).toThrow(AiInvalidResponseError);
  });

  it("accepts SENSITIVE intent with a plan", () => {
    const result = validateStructuredResponse({
      intent: "SENSITIVE",
      reply: "I'll draft this, but sending requires your approval.",
      plan: minimalPlan({ title: "Send a message" }),
    });
    expect(result.intent).toBe("SENSITIVE");
  });

  it("defaults deliverables to an empty array when the model omits it, the same way assumptions does", () => {
    const plan = minimalPlan();
    delete (plan as Record<string, unknown>).deliverables;
    const result = validateStructuredResponse({ intent: "TASK", reply: "Here's the plan.", plan });
    expect(result.plan?.deliverables).toEqual([]);
  });

  it("preserves explicit deliverables", () => {
    const plan = minimalPlan({ deliverables: ["update.txt saved to Desktop"] });
    const result = validateStructuredResponse({ intent: "TASK", reply: "Here's the plan.", plan });
    expect(result.plan?.deliverables).toEqual(["update.txt saved to Desktop"]);
  });

  it("accepts a step's stage label and requiredApp (Sprint 9 multi-application workflow fields)", () => {
    const plan = minimalPlan({
      steps: [
        { description: "Type into Notepad.", requiresApproval: false, actionKind: "TYPE_TEXT", actionParameters: { text: "hi" }, stage: "Write", requiredApp: "notepad" },
      ],
    });
    const result = validateStructuredResponse({ intent: "TASK", reply: "Plan", plan });
    expect(result.plan?.steps[0].stage).toBe("Write");
    expect(result.plan?.steps[0].requiredApp).toBe("notepad");
  });

  it("defaults a step's stage/requiredApp to null when omitted", () => {
    const result = validateStructuredResponse({ intent: "TASK", reply: "Plan", plan: minimalPlan() });
    expect(result.plan?.steps[0].stage).toBeNull();
    expect(result.plan?.steps[0].requiredApp).toBeNull();
  });

  it("rejects a requiredApp outside the approved applications catalog", () => {
    const plan = minimalPlan({
      steps: [{ description: "Type into something unapproved.", requiresApproval: false, requiredApp: "not-a-real-app" }],
    });
    expect(() => validateStructuredResponse({ intent: "TASK", reply: "Plan", plan })).toThrow(AiInvalidResponseError);
  });

  it("supports a pre-declared alternativeActionKind fallback on a step", () => {
    const plan = minimalPlan({
      steps: [
        {
          description: "Launch a text editor.",
          requiresApproval: false,
          actionKind: "LAUNCH_APP",
          actionParameters: { appId: "notepad" },
          alternativeActionKind: "LAUNCH_APP",
          alternativeActionParameters: { appId: "paint" },
        },
      ],
    });
    const result = validateStructuredResponse({ intent: "TASK", reply: "Plan", plan });
    expect(result.plan?.steps[0].alternativeActionKind).toBe("LAUNCH_APP");
    expect(result.plan?.steps[0].alternativeActionParameters).toEqual({ appId: "paint" });
  });
});

describe("validateStructuredResponse — rejecting unsupported/invalid actions", () => {
  it("rejects an invented action kind outside the fixed catalog", () => {
    const plan = minimalPlan({ steps: [{ description: "Delete everything.", requiresApproval: true, actionKind: "DELETE_ALL_FILES" }] });
    expect(() => validateStructuredResponse({ intent: "SENSITIVE", reply: "Plan", plan })).toThrow(AiInvalidResponseError);
  });

  it("rejects a step missing a required parameter for its action kind", () => {
    const plan = minimalPlan({ steps: [{ description: "Launch something.", requiresApproval: false, actionKind: "LAUNCH_APP", actionParameters: {} }] });
    expect(() => validateStructuredResponse({ intent: "TASK", reply: "Plan", plan })).toThrow(AiInvalidResponseError);
  });

  it("rejects a parameter not declared for that action kind", () => {
    const plan = minimalPlan({
      steps: [{ description: "Launch Notepad.", requiresApproval: false, actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad", unexpected: "value" } }],
    });
    expect(() => validateStructuredResponse({ intent: "TASK", reply: "Plan", plan })).toThrow(AiInvalidResponseError);
  });

  it("rejects an unsupported alternativeActionKind the same way it rejects an unsupported primary actionKind", () => {
    const plan = minimalPlan({
      steps: [
        {
          description: "Launch something.",
          requiresApproval: false,
          actionKind: "LAUNCH_APP",
          actionParameters: { appId: "notepad" },
          alternativeActionKind: "RUN_SHELL_COMMAND",
          alternativeActionParameters: { command: "rm -rf /" },
        },
      ],
    });
    expect(() => validateStructuredResponse({ intent: "TASK", reply: "Plan", plan })).toThrow(AiInvalidResponseError);
  });

  it("rejects an empty steps array for a brand-new plan", () => {
    const plan = minimalPlan({ steps: [] });
    expect(() => validateStructuredResponse({ intent: "TASK", reply: "Plan", plan })).toThrow(AiInvalidResponseError);
  });

  it("rejects an unknown top-level intent", () => {
    expect(() => validateStructuredResponse({ intent: "DO_ANYTHING", reply: "ok" })).toThrow(AiInvalidResponseError);
  });
});

describe("validateStepsArray — approval requirement detection", () => {
  it("defaults requiresApproval to false when omitted", () => {
    const steps = validateStepsArray([{ description: "Just look around." }], "steps", { requireNonEmpty: true });
    expect(steps[0].requiresApproval).toBe(false);
  });

  it("preserves an explicit requiresApproval: true", () => {
    const steps = validateStepsArray([{ description: "Send the email.", requiresApproval: true }], "steps", { requireNonEmpty: true });
    expect(steps[0].requiresApproval).toBe(true);
  });

  it("allows an empty array when requireNonEmpty is false (a replan's 'no alternative' signal)", () => {
    const steps = validateStepsArray([], "steps", { requireNonEmpty: false });
    expect(steps).toEqual([]);
  });
});
