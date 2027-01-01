import { describe, expect, it } from "vitest";
import {
  substitutePlaceholders,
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

  it("accepts every Sprint 9 multi-application action kind with its declared parameters", () => {
    expect(validateTaskStepActionParameters("ACTIVATE_APP", { appId: "notepad" })).toEqual({ appId: "notepad" });
    expect(validateTaskStepActionParameters("CAPTURE_CLIPBOARD", { captureKey: "total" })).toEqual({ captureKey: "total" });
    expect(validateTaskStepActionParameters("SET_CLIPBOARD", { text: "{{total}}" })).toEqual({ text: "{{total}}" });
    expect(validateTaskStepActionParameters("LIST_DIRECTORY", {})).toEqual({});
    expect(validateTaskStepActionParameters("LIST_DIRECTORY", { path: "Documents" })).toEqual({ path: "Documents" });
    expect(validateTaskStepActionParameters("VERIFY_DIRECTORY_CONTAINS", { expectedEntryName: "report.pdf" })).toEqual({ expectedEntryName: "report.pdf" });
    expect(validateTaskStepActionParameters("MOVE_FILE", { from: "a.txt", to: "b/a.txt" })).toEqual({ from: "a.txt", to: "b/a.txt" });
  });

  it("enforces MOVE_FILE.overwrite as a string enum", () => {
    expect(() => validateTaskStepActionParameters("MOVE_FILE", { from: "a.txt", to: "b.txt", overwrite: "yes" })).toThrow(TaskStepActionValidationError);
    expect(validateTaskStepActionParameters("MOVE_FILE", { from: "a.txt", to: "b.txt", overwrite: "true" })).toEqual({ from: "a.txt", to: "b.txt", overwrite: "true" });
  });
});

describe("substitutePlaceholders — cross-application information transfer", () => {
  it("substitutes every {{key}} reference with its captured value", () => {
    const result = substitutePlaceholders("Grand total: {{total}}, from {{source}}.", { total: "$4,200", source: "Invoice.pdf" });
    expect(result).toEqual({ ok: true, text: "Grand total: $4,200, from Invoice.pdf." });
  });

  it("passes through text with no placeholders unchanged", () => {
    expect(substitutePlaceholders("No placeholders here.", {})).toEqual({ ok: true, text: "No placeholders here." });
  });

  it("fails closed — never fabricates — when a referenced key was never captured", () => {
    const result = substitutePlaceholders("Total: {{total}}", {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/never captured/);
      expect(result.error).toMatch(/\{\{total\}\}/);
    }
  });

  it("reports every missing key, not just the first", () => {
    const result = substitutePlaceholders("{{a}} and {{b}}", {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/\{\{a\}\}/);
      expect(result.error).toMatch(/\{\{b\}\}/);
    }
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
