import { describe, expect, it } from "vitest";
import {
  summarizeTaskSteps,
  validateTaskStepActionParameters,
  TaskStepActionValidationError,
} from "./taskOrchestration";

describe("validateTaskStepActionParameters", () => {
  it("accepts a valid LAUNCH_APP invocation", () => {
    expect(validateTaskStepActionParameters("LAUNCH_APP", { appId: "notepad" })).toEqual({ appId: "notepad" });
  });

  it("rejects an unknown action kind", () => {
    expect(() => validateTaskStepActionParameters("DELETE_EVERYTHING", {})).toThrow(TaskStepActionValidationError);
  });

  it("rejects a missing required parameter", () => {
    expect(() => validateTaskStepActionParameters("LAUNCH_APP", {})).toThrow(TaskStepActionValidationError);
  });

  it("rejects an undeclared parameter", () => {
    expect(() => validateTaskStepActionParameters("LAUNCH_APP", { appId: "notepad", extra: 1 })).toThrow(TaskStepActionValidationError);
  });

  it("enforces an enum constraint (SAVE_FILE_AS.location)", () => {
    expect(() => validateTaskStepActionParameters("SAVE_FILE_AS", { fileName: "a.txt", location: "Downloads" })).toThrow(TaskStepActionValidationError);
    expect(validateTaskStepActionParameters("SAVE_FILE_AS", { fileName: "a.txt", location: "Desktop" })).toEqual({ fileName: "a.txt", location: "Desktop" });
  });

  it("rejects a non-string value for a declared field", () => {
    expect(() => validateTaskStepActionParameters("LAUNCH_APP", { appId: 123 })).toThrow(TaskStepActionValidationError);
  });
});

describe("summarizeTaskSteps — completion intelligence", () => {
  it("reports fullyVerified=true when a verifying step (SAVE_FILE_AS) completed", () => {
    const { fullyVerified, completionSummary } = summarizeTaskSteps(
      [
        { status: "COMPLETED", actionKind: "LAUNCH_APP", lastError: null },
        { status: "COMPLETED", actionKind: "SAVE_FILE_AS", lastError: null },
      ],
      0,
    );
    expect(fullyVerified).toBe(true);
    expect(completionSummary).toMatch(/independently verified/);
  });

  it("reports fullyVerified=true when the plan never made a verifiable claim at all", () => {
    const { fullyVerified, completionSummary } = summarizeTaskSteps(
      [{ status: "COMPLETED", actionKind: "LAUNCH_APP", lastError: null }],
      0,
    );
    expect(fullyVerified).toBe(true);
    expect(completionSummary).toMatch(/nothing independently verifiable/);
  });

  it("reports fullyVerified=false when a verifiable claim existed but never completed (partial completion)", () => {
    const { fullyVerified, completionSummary } = summarizeTaskSteps(
      [
        { status: "COMPLETED", actionKind: "LAUNCH_APP", lastError: null },
        { status: "FAILED", actionKind: "SAVE_FILE_AS", lastError: "Could not verify the file was saved." },
      ],
      0,
    );
    expect(fullyVerified).toBe(false);
    expect(completionSummary).toMatch(/could not independently verify/i);
    expect(completionSummary).toMatch(/1 step\(s\) failed/);
  });

  it("never reports fullyVerified=true merely because every step issued its action — downgrades the moment a verifying step didn't itself succeed", () => {
    const { fullyVerified } = summarizeTaskSteps(
      [{ status: "COMPLETED", actionKind: "VERIFY_SCREEN_CONTAINS", lastError: null }],
      0,
    );
    expect(fullyVerified).toBe(true); // the one verifying step DID complete — a real pass, not an assumption.

    const downgraded = summarizeTaskSteps([{ status: "SKIPPED", actionKind: "VERIFY_SCREEN_CONTAINS", lastError: "Superseded by adaptive recovery (replan after step 1): x" }], 1);
    expect(downgraded.fullyVerified).toBe(false);
  });

  it("mentions how many times the plan was automatically revised", () => {
    const { completionSummary } = summarizeTaskSteps([{ status: "COMPLETED", actionKind: null, lastError: null }], 2);
    expect(completionSummary).toMatch(/revised 2 time\(s\)/);
  });

  it("distinguishes steps superseded by replanning from steps skipped for having no supported action", () => {
    const { completionSummary } = summarizeTaskSteps(
      [
        { status: "SKIPPED", actionKind: null, lastError: null },
        { status: "SKIPPED", actionKind: "LAUNCH_APP", lastError: "Superseded by adaptive recovery (replan after step 2): x" },
      ],
      1,
    );
    expect(completionSummary).toMatch(/1 step\(s\) had no supported action and were skipped/);
    expect(completionSummary).toMatch(/1 step\(s\) were superseded by automatic plan revisions/);
  });
});
