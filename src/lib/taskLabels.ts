import type { TaskStatus, TaskStepStatus } from "@shared/types/models";

/**
 * Human-facing labels for task/step status.
 *
 * A task is only ever run when the user explicitly starts or resumes
 * it — nothing here executes on its own just because a plan was
 * proposed, so "Planned — not started" still accurately describes a
 * fresh PENDING task.
 */
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  PENDING: "Planned — not started",
  RUNNING: "Running",
  PAUSED: "Paused",
  COMPLETED: "Completed",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
};

export const TASK_STEP_STATUS_LABEL: Record<TaskStepStatus, string> = {
  PENDING: "Not started",
  RUNNING: "Running",
  AWAITING_APPROVAL: "Awaiting approval",
  COMPLETED: "Completed",
  FAILED: "Failed",
  SKIPPED: "Skipped",
};
