import { describe, expect, it } from "vitest";
import { requiresApprovalForInvocation } from "./agentActions";

/**
 * Pure-function tests for the actual enforcement of "require approval for
 * overwriting files, sending messages, or acting on a consequential
 * on-screen target" — `requiresApprovalForInvocation` is the single trust
 * boundary both `backend/agent/agentManager.ts` (before ever forwarding
 * anything to the Windows Agent) and the real agent process consult. No
 * I/O here, so every branch is directly testable without the rest of the
 * stack.
 */

describe("requiresApprovalForInvocation — file overwrite protection", () => {
  it("never requires approval to create a brand-new file", () => {
    expect(requiresApprovalForInvocation("fs.createFile", { path: "a.txt", content: "hi" })).toBe(false);
  });

  it("requires approval to overwrite an existing file via fs.createFile", () => {
    expect(requiresApprovalForInvocation("fs.createFile", { path: "a.txt", overwrite: true })).toBe(true);
  });

  it("does not require approval when overwrite is merely truthy-looking but not the literal boolean true", () => {
    expect(requiresApprovalForInvocation("fs.createFile", { path: "a.txt", overwrite: "true" as unknown as boolean })).toBe(false);
  });

  it("never requires approval for a plain fs.moveFile with no overwrite (Sprint 9)", () => {
    expect(requiresApprovalForInvocation("fs.moveFile", { from: "a.txt", to: "b.txt" })).toBe(false);
  });

  it("requires approval to overwrite an existing file at the destination via fs.moveFile (Sprint 9)", () => {
    expect(requiresApprovalForInvocation("fs.moveFile", { from: "a.txt", to: "b.txt", overwrite: true })).toBe(true);
  });

  it("never requires approval for unrelated LOW-permission Sprint 9 actions (clipboard, listDirectory, activateWindow)", () => {
    expect(requiresApprovalForInvocation("clipboard.readText", {})).toBe(false);
    expect(requiresApprovalForInvocation("clipboard.writeText", { text: "hello" })).toBe(false);
    expect(requiresApprovalForInvocation("fs.listDirectory", {})).toBe(false);
    expect(requiresApprovalForInvocation("app.activateWindow", { titleHint: "Notepad" })).toBe(false);
  });
});

describe("requiresApprovalForInvocation — communication app + sensitive target protections still apply regardless of which app is active", () => {
  it("requires approval to type into a window that looks like a communication app", () => {
    expect(requiresApprovalForInvocation("input.typeText", { text: "hi" }, { activeWindowTitle: "Inbox - Outlook" })).toBe(true);
  });

  it("does not require approval to type into an unrelated window", () => {
    expect(requiresApprovalForInvocation("input.typeText", { text: "hi" }, { activeWindowTitle: "Notepad" })).toBe(false);
  });

  it("requires approval to click/type/shortcut a consequential-looking target regardless of the application", () => {
    expect(requiresApprovalForInvocation("input.click", { x: 1, y: 1 }, { targetLabel: "Send" })).toBe(true);
    expect(requiresApprovalForInvocation("input.click", { x: 1, y: 1 }, { targetLabel: "Delete file" })).toBe(true);
    expect(requiresApprovalForInvocation("input.click", { x: 1, y: 1 }, { targetLabel: "Cancel" })).toBe(false);
  });
});
