import { describe, expect, it } from "vitest";
import { validateReplanResponse } from "./replanEngine";
import { AiInvalidResponseError } from "./errors";

/**
 * Pure validation tests for Sprint 8's replan-proposal schema — the
 * trust boundary `attemptReplan` (backend/services/
 * taskOrchestratorService.ts) relies on before ever touching a task's
 * real steps. See backend/services/taskOrchestratorService.test.ts for
 * how a validated proposal is actually applied.
 */

describe("validateReplanResponse", () => {
  it("accepts a genuine alternative with a rationale", () => {
    const result = validateReplanResponse({
      rationale: "Paint is not installed; Notepad is available and serves the same purpose.",
      steps: [{ description: "Launch Notepad instead.", requiresApproval: false, actionKind: "LAUNCH_APP", actionParameters: { appId: "notepad" } }],
    });
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].actionKind).toBe("LAUNCH_APP");
  });

  it("accepts an empty steps array as the explicit 'no safe alternative' signal", () => {
    const result = validateReplanResponse({
      rationale: "No approved application can substitute for the one that failed.",
      steps: [],
    });
    expect(result.steps).toEqual([]);
  });

  it("rejects a missing rationale", () => {
    expect(() => validateReplanResponse({ steps: [] })).toThrow(AiInvalidResponseError);
  });

  it("rejects an empty-string rationale", () => {
    expect(() => validateReplanResponse({ rationale: "   ", steps: [] })).toThrow(AiInvalidResponseError);
  });

  it("rejects a proposed step using an action kind outside the fixed catalog", () => {
    expect(() =>
      validateReplanResponse({
        rationale: "Try a shell command instead.",
        steps: [{ description: "Run a script.", requiresApproval: false, actionKind: "RUN_SHELL_COMMAND", actionParameters: { command: "echo hi" } }],
      }),
    ).toThrow(AiInvalidResponseError);
  });

  it("rejects a response that isn't an object", () => {
    expect(() => validateReplanResponse("not an object")).toThrow(AiInvalidResponseError);
  });

  it("preserves requiresApproval on a replanned step that is itself consequential", () => {
    const result = validateReplanResponse({
      rationale: "Deleting the old draft first requires approval, same as any other destructive step.",
      steps: [{ description: "Delete the old draft.", requiresApproval: true }],
    });
    expect(result.steps[0].requiresApproval).toBe(true);
  });
});
