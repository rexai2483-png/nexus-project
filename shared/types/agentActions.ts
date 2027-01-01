/**
 * The Windows Agent's action registry — metadata only.
 *
 * This catalog is the single source of truth for "what the agent is
 * allowed to do" and is imported by both sides of the system:
 *  - backend/agent/agentManager.ts validates a submitted action against
 *    it BEFORE ever forwarding anything to the agent process.
 *  - agent/actions/registry.ts validates again, independently, right
 *    before executing a handler.
 * The actual handlers (what each action DOES) live only in
 * agent/actions/*.ts — this file never imports anything Windows/OS
 * specific, so it's safe for the renderer to read too (e.g. to render a
 * permission badge) without pulling in automation code.
 */

export type AgentActionType =
  | "app.launch"
  | "app.isRunning"
  | "app.getActiveWindow"
  | "app.activateWindow"
  | "screen.captureScreenshot"
  | "screen.captureActiveWindow"
  | "input.moveMouse"
  | "input.click"
  | "input.typeText"
  | "input.sendShortcut"
  | "input.scroll"
  | "clipboard.readText"
  | "clipboard.writeText"
  | "fs.listDirectory"
  | "fs.readFileMetadata"
  | "fs.createFolder"
  | "fs.createFile"
  | "fs.moveFile";

/** LOW: safe, reversible. ELEVATED: changes device state. SENSITIVE: hard/impossible to undo, or touches other people/data. */
export type AgentPermissionLevel = "LOW" | "ELEVATED" | "SENSITIVE";

export type AgentParamFieldType = "string" | "number" | "boolean";

export interface AgentParamField {
  name: string;
  type: AgentParamFieldType;
  required: boolean;
  description: string;
}

export interface AgentActionDefinitionMeta {
  type: AgentActionType;
  label: string;
  description: string;
  permissionLevel: AgentPermissionLevel;
  /** Static default. The actual decision also depends on the submitted
   *  parameters — see `requiresApprovalForInvocation` below. */
  requiresApprovalByDefault: boolean;
  cancellable: boolean;
  timeoutMs: number;
  params: AgentParamField[];
}

export const AGENT_ACTION_CATALOG: Record<AgentActionType, AgentActionDefinitionMeta> = {
  "app.launch": {
    type: "app.launch",
    label: "Launch application",
    description: "Launches an application from the approved applications catalog.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 10_000,
    params: [{ name: "appId", type: "string", required: true, description: 'Approved application id, e.g. "notepad".' }],
  },
  "app.isRunning": {
    type: "app.isRunning",
    label: "Check if application is running",
    description: "Reports whether an approved application currently has a running process.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "appId", type: "string", required: true, description: "Approved application id." }],
  },
  "app.getActiveWindow": {
    type: "app.getActiveWindow",
    label: "Get active window",
    description: "Returns the title and screen region of the currently focused window.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [],
  },
  "app.activateWindow": {
    type: "app.activateWindow",
    label: "Activate window",
    description:
      "Brings an already-open window whose title matches a hint to the foreground — Sprint 9's multi-application " +
      "context switch. Never launches a new process; see app.launch for that.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "titleHint", type: "string", required: true, description: 'Substring to match against open window titles, e.g. "Notepad".' }],
  },
  "screen.captureScreenshot": {
    type: "screen.captureScreenshot",
    label: "Capture screenshot",
    description:
      "Captures the current desktop and stores it for review. Every capture is recorded — never taken silently.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 10_000,
    params: [],
  },
  "screen.captureActiveWindow": {
    type: "screen.captureActiveWindow",
    label: "Capture active window",
    description:
      "Captures only the currently focused window and stores it for review. Fails clearly if no window is focused " +
      "or window metadata isn't available, rather than silently falling back to a full-desktop capture.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 10_000,
    params: [],
  },
  "input.moveMouse": {
    type: "input.moveMouse",
    label: "Move mouse",
    description: "Moves the mouse pointer to a specific screen coordinate.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: true,
    timeoutMs: 5_000,
    params: [
      { name: "x", type: "number", required: true, description: "Target X coordinate." },
      { name: "y", type: "number", required: true, description: "Target Y coordinate." },
    ],
  },
  "input.click": {
    type: "input.click",
    label: "Click",
    description: "Clicks the mouse at a specific screen coordinate.",
    permissionLevel: "ELEVATED",
    requiresApprovalByDefault: false,
    cancellable: true,
    timeoutMs: 5_000,
    params: [
      { name: "x", type: "number", required: true, description: "Target X coordinate." },
      { name: "y", type: "number", required: true, description: "Target Y coordinate." },
      { name: "button", type: "string", required: false, description: '"left" or "right" (default "left").' },
    ],
  },
  "input.typeText": {
    type: "input.typeText",
    label: "Type text",
    description: "Types text at the current input focus. Requires approval when the focused window looks like a communication app.",
    permissionLevel: "ELEVATED",
    requiresApprovalByDefault: false,
    cancellable: true,
    timeoutMs: 15_000,
    params: [{ name: "text", type: "string", required: true, description: "Text to type." }],
  },
  "input.sendShortcut": {
    type: "input.sendShortcut",
    label: "Send keyboard shortcut",
    description:
      "Sends an approved keyboard shortcut or navigation key (key combination) from a fixed catalog — " +
      'e.g. "save", "copy", "enter", "tab", "escape".',
    permissionLevel: "ELEVATED",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "shortcut", type: "string", required: true, description: 'Approved shortcut/key id, e.g. "save", "enter", "tab".' }],
  },
  "input.scroll": {
    type: "input.scroll",
    label: "Scroll",
    description: "Scrolls the mouse wheel in one direction, optionally at a specific screen position first.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [
      { name: "x", type: "number", required: false, description: "Move here before scrolling (optional)." },
      { name: "y", type: "number", required: false, description: "Move here before scrolling (optional)." },
      { name: "direction", type: "string", required: true, description: '"up", "down", "left", or "right".' },
      { name: "amount", type: "number", required: false, description: 'Number of scroll "steps" (default 3).' },
    ],
  },
  "clipboard.readText": {
    type: "clipboard.readText",
    label: "Read clipboard",
    description: "Reads the current text content of the system clipboard — the Sprint 9 mechanism for NEXUS to know exactly what was transferred between applications, never guessing it.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [],
  },
  "clipboard.writeText": {
    type: "clipboard.writeText",
    label: "Write clipboard",
    description: "Replaces the system clipboard's text content — used to stage content NEXUS composed itself (e.g. from previously captured information) before pasting it into another application.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "text", type: "string", required: true, description: "The exact text to place on the clipboard." }],
  },
  "fs.listDirectory": {
    type: "fs.listDirectory",
    label: "List directory",
    description: "Lists the contents of a directory inside the approved workspace.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "path", type: "string", required: false, description: "Path relative to the approved workspace root (default: root)." }],
  },
  "fs.readFileMetadata": {
    type: "fs.readFileMetadata",
    label: "Read file metadata",
    description: "Reads size/timestamps for a file inside the approved workspace.",
    permissionLevel: "LOW",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "path", type: "string", required: true, description: "Path relative to the approved workspace root." }],
  },
  "fs.createFolder": {
    type: "fs.createFolder",
    label: "Create folder",
    description: "Creates a new folder inside the approved workspace.",
    permissionLevel: "ELEVATED",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [{ name: "path", type: "string", required: true, description: "Path relative to the approved workspace root." }],
  },
  "fs.createFile": {
    type: "fs.createFile",
    label: "Create file",
    description: "Creates a file inside the approved workspace. Overwriting an existing file always requires approval.",
    permissionLevel: "ELEVATED",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [
      { name: "path", type: "string", required: true, description: "Path relative to the approved workspace root." },
      { name: "content", type: "string", required: false, description: "Initial file content (default empty)." },
      { name: "overwrite", type: "boolean", required: false, description: "Must be true to replace an existing file (default false)." },
    ],
  },
  "fs.moveFile": {
    type: "fs.moveFile",
    label: "Move/rename file",
    description:
      "Moves or renames a file inside the approved workspace — Sprint 9's file-organization primitive. Both paths " +
      "are confined to the approved workspace root, the same sandbox fs.createFile already uses. Overwriting an " +
      "existing file at the destination always requires approval.",
    permissionLevel: "ELEVATED",
    requiresApprovalByDefault: false,
    cancellable: false,
    timeoutMs: 5_000,
    params: [
      { name: "from", type: "string", required: true, description: "Source path relative to the approved workspace root." },
      { name: "to", type: "string", required: true, description: "Destination path relative to the approved workspace root." },
      { name: "overwrite", type: "boolean", required: false, description: "Must be true to replace an existing file at the destination (default false)." },
    ],
  },
};

/** Window titles that look like a communication app — typing into one always requires approval. */
export const COMMUNICATION_APP_TITLE_PATTERN =
  /outlook|gmail|mail\s|slack|teams|discord|whatsapp|telegram|messenger|skype|zoom|signal/i;

/**
 * Visible labels that make interacting with THAT specific element a
 * consequential/externally-visible action regardless of which window it's
 * in — "send a message", "submit a payment", "delete a file", "install
 * something" — so a vision-guided click/type/shortcut targeting an element
 * with one of these labels always requires approval, the same way typing
 * into a communication app's window always does. This is deliberately a
 * property of the TARGET, not the action type: clicking is LOW-friction in
 * general, but clicking the one button labeled "Send" is not.
 */
export const SENSITIVE_TARGET_LABEL_PATTERN =
  /\b(send|submit|delete|remove|pay|purchase|buy(?:\s*now)?|checkout|confirm(?:\s*order)?|place\s*order|install|uninstall|log\s*out|sign\s*out|deactivate|unsubscribe|cancel\s*subscription)\b/i;

export interface ApprovalDecisionContext {
  /** Title of the window that was focused immediately before this action would run, if known. */
  activeWindowTitle?: string | null;
  /** The visible label of the specific UI element this invocation targets, when known (vision-guided interactions only — see shared/types/visionActions.ts). */
  targetLabel?: string | null;
}

/**
 * Whether a specific, fully-parameterized action invocation requires
 * human approval before it may execute. Deliberately a function of both
 * the action type AND its actual parameters/context — approval applies
 * to the exact action being requested, never blanket-authorizing every
 * invocation of a type for the rest of a session.
 */
export function requiresApprovalForInvocation(
  type: AgentActionType,
  parameters: Record<string, unknown>,
  context: ApprovalDecisionContext = {},
): boolean {
  const definition = AGENT_ACTION_CATALOG[type];
  if (definition.requiresApprovalByDefault) return true;

  if ((type === "fs.createFile" || type === "fs.moveFile") && parameters.overwrite === true) {
    return true;
  }

  if (
    (type === "input.typeText" || type === "input.sendShortcut") &&
    typeof context.activeWindowTitle === "string" &&
    COMMUNICATION_APP_TITLE_PATTERN.test(context.activeWindowTitle)
  ) {
    return true;
  }

  if (
    (type === "input.click" || type === "input.typeText" || type === "input.sendShortcut") &&
    typeof context.targetLabel === "string" &&
    SENSITIVE_TARGET_LABEL_PATTERN.test(context.targetLabel)
  ) {
    return true;
  }

  return false;
}
