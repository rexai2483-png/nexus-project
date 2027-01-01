import { clipboard } from "@nut-tree-fork/nut-js";
import { registerAction } from "./registry";

/**
 * Sprint 9's cross-application information transfer primitive: the real
 * OS clipboard, the same mechanism a human uses with Ctrl+C/Ctrl+V. This
 * is deliberately the ONLY new mechanism introduced for moving
 * information between applications — no separate in-memory channel, no
 * new execution path. Reading it back (`clipboard.readText`) lets NEXUS
 * know exactly what was transferred rather than assuming the content of
 * whatever it just told the agent to copy.
 */

registerAction("clipboard.readText", async () => {
  const text = await clipboard.getContent();
  return { text };
});

registerAction("clipboard.writeText", async (parameters) => {
  const text = parameters.text as string;
  await clipboard.setContent(text);
  return { written: true };
});
