import { prisma } from "../db/client";
import type { StructuredPlan, StructuredPlanStep } from "../ai/schema";
import type { Task, TaskDetail, TaskReplan, TaskStatus, TaskStep, TaskStepStatus } from "../../shared/types/models";
import { toApprovalRequestDto } from "./approvalService";

interface TaskRow {
  id: string;
  title: string;
  description: string | null;
  instruction: string | null;
  objective: string | null;
  risks: unknown;
  requiredResources: unknown;
  completionCriteria: string | null;
  sensitive: boolean;
  status: string;
  lastError: string | null;
  assumptions: unknown;
  replanCount: number;
  maxReplans: number;
  completionSummary: string | null;
  fullyVerified: boolean;
  conversationId: string | null;
  createdAt: Date;
  updatedAt: Date;
  _count: { steps: number; approvalRequests: number };
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function toTaskDto(row: TaskRow): Task {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    instruction: row.instruction,
    objective: row.objective,
    risks: toStringArray(row.risks),
    requiredResources: toStringArray(row.requiredResources),
    completionCriteria: row.completionCriteria,
    sensitive: row.sensitive,
    status: row.status as TaskStatus,
    lastError: row.lastError,
    assumptions: toStringArray(row.assumptions),
    replanCount: row.replanCount,
    maxReplans: row.maxReplans,
    completionSummary: row.completionSummary,
    fullyVerified: row.fullyVerified,
    conversationId: row.conversationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    stepCount: row._count.steps,
    pendingApprovalCount: row._count.approvalRequests,
  };
}

interface TaskStepRow {
  id: string;
  taskId: string;
  order: number;
  description: string;
  requiresApproval: boolean;
  status: string;
  actionKind: string | null;
  actionParameters: unknown;
  expectedOutcome: string | null;
  attemptCount: number;
  lastError: string | null;
  alternativeActionKind: string | null;
  alternativeActionParameters: unknown;
  isReplanned: boolean;
  observation: string | null;
  createdAt: Date;
  updatedAt: Date;
}

function toTaskStepDto(row: TaskStepRow): TaskStep {
  return {
    id: row.id,
    taskId: row.taskId,
    order: row.order,
    description: row.description,
    requiresApproval: row.requiresApproval,
    status: row.status as TaskStepStatus,
    actionKind: row.actionKind,
    actionParameters: (row.actionParameters as Record<string, unknown> | null) ?? null,
    expectedOutcome: row.expectedOutcome,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
    alternativeActionKind: row.alternativeActionKind,
    alternativeActionParameters: (row.alternativeActionParameters as Record<string, unknown> | null) ?? null,
    isReplanned: row.isReplanned,
    observation: row.observation,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

interface TaskReplanRow {
  id: string;
  taskId: string;
  atStepOrder: number;
  reason: string;
  previousSteps: unknown;
  newSteps: unknown;
  accepted: boolean;
  createdAt: Date;
}

function toTaskReplanDto(row: TaskReplanRow): TaskReplan {
  return {
    id: row.id,
    taskId: row.taskId,
    atStepOrder: row.atStepOrder,
    reason: row.reason,
    previousSteps: toStringArray(row.previousSteps),
    newSteps: toStringArray(row.newSteps),
    accepted: row.accepted,
    createdAt: row.createdAt.toISOString(),
  };
}

const TASK_COUNT_INCLUDE = {
  _count: {
    select: {
      steps: true,
      approvalRequests: { where: { status: "PENDING" } },
    },
  },
} as const;

/**
 * Lists tasks, most recent first.
 *
 * Returns whatever is actually in the local database — there is no task
 * execution engine yet in this foundation, so a fresh install correctly
 * returns an empty list rather than placeholder data.
 */
export async function listTasks(): Promise<Task[]> {
  const rows = await prisma.task.findMany({
    orderBy: { createdAt: "desc" },
    take: 100,
    include: TASK_COUNT_INCLUDE,
  });
  return rows.map(toTaskDto);
}

/** Loads one task with its ordered steps, approval requests, and adaptive-recovery history, or null if it doesn't exist. */
export async function getTask(taskId: string): Promise<TaskDetail | null> {
  const row = await prisma.task.findUnique({
    where: { id: taskId },
    include: {
      ...TASK_COUNT_INCLUDE,
      steps: { orderBy: { order: "asc" } },
      approvalRequests: { orderBy: { requestedAt: "asc" } },
      replans: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!row) return null;

  return {
    ...toTaskDto(row),
    steps: row.steps.map(toTaskStepDto),
    approvalRequests: row.approvalRequests.map(toApprovalRequestDto),
    replans: row.replans.map(toTaskReplanDto),
  };
}

/**
 * Builds the Prisma `createMany` input for a batch of plan steps starting
 * at `startOrder + 1` — the one place that turns a `StructuredPlanStep`
 * into a `TaskStep` row, shared by `createTaskFromPlan` (the initial
 * plan) and `appendReplannedSteps` (Sprint 8 adaptive recovery) so the
 * two can never drift on what fields a step actually gets.
 */
function buildStepCreateInputs(
  taskId: string,
  steps: StructuredPlanStep[],
  options: { startOrder: number; sensitive: boolean; isReplanned: boolean },
) {
  return steps.map((step, index) => ({
    taskId,
    order: options.startOrder + index + 1,
    description: step.description,
    // A sensitive task requires approval on every step regardless of
    // what the model proposed — the server, not the model, is the
    // trust boundary for this safety gate. Replanning never relaxes
    // this either.
    requiresApproval: options.sensitive ? true : step.requiresApproval,
    status: "PENDING",
    actionKind: step.actionKind,
    actionParameters: step.actionParameters ?? undefined,
    alternativeActionKind: step.alternativeActionKind,
    alternativeActionParameters: step.alternativeActionParameters ?? undefined,
    expectedOutcome: step.expectedOutcome,
    isReplanned: options.isReplanned,
  }));
}

/**
 * Persists an AI-generated plan as a Task with ordered TaskSteps.
 *
 * Nothing here executes anything — this only ever creates PENDING
 * (planned, not started) rows. Any step the AI flagged as needing
 * approval — or every step, unconditionally, when the plan was
 * classified SENSITIVE — gets a matching PENDING ApprovalRequest, so the
 * existing approvals system has real data to show instead of needing a
 * separate "requires approval" concept bolted on later.
 */
export async function createTaskFromPlan(params: {
  conversationId: string;
  instruction: string;
  sensitive: boolean;
  plan: StructuredPlan;
}): Promise<TaskDetail> {
  const { conversationId, instruction, sensitive, plan } = params;

  const createdTaskId = await prisma.$transaction(async (tx) => {
    const task = await tx.task.create({
      data: {
        title: plan.title,
        description: plan.objective,
        instruction,
        objective: plan.objective,
        risks: plan.risks,
        requiredResources: plan.requiredResources,
        completionCriteria: plan.completionCriteria,
        assumptions: plan.assumptions,
        sensitive,
        status: "PENDING",
        conversationId,
      },
    });

    await tx.taskStep.createMany({
      data: buildStepCreateInputs(task.id, plan.steps, { startOrder: 0, sensitive, isReplanned: false }),
    });

    const stepsNeedingApproval = plan.steps.filter((step) => sensitive || step.requiresApproval);
    if (stepsNeedingApproval.length > 0) {
      const createdSteps = await tx.taskStep.findMany({
        where: { taskId: task.id },
        orderBy: { order: "asc" },
      });
      await tx.approvalRequest.createMany({
        data: plan.steps
          .map((step, index) => ({ step, stepRow: createdSteps[index] }))
          .filter(({ step }) => sensitive || step.requiresApproval)
          .map(({ step, stepRow }) => ({
            taskId: task.id,
            taskStepId: stepRow.id,
            title: `Approve: ${step.description}`,
            description: `NEXUS will not proceed with this step as part of "${plan.title}" until it is approved.`,
            status: "PENDING",
          })),
      });
    }

    return task.id;
  });

  const detail = await getTask(createdTaskId);
  if (!detail) {
    throw new Error("Task was created but could not be reloaded.");
  }
  return detail;
}

/**
 * Sprint 8 adaptive recovery: marks every step of `taskId` with
 * `order >= fromOrder` that hasn't already COMPLETED as SKIPPED with
 * `note` as its `lastError` — the steps a replan is about to replace.
 * Never touches a COMPLETED step (execution history is preserved,
 * never rewritten) and never touches a step with a lower order (those
 * either already ran or are earlier in a sequence that hasn't changed).
 */
export async function supersedeStepsFrom(params: { taskId: string; fromOrder: number; note: string }): Promise<void> {
  await prisma.taskStep.updateMany({
    where: { taskId: params.taskId, order: { gte: params.fromOrder }, status: { not: "COMPLETED" } },
    data: { status: "SKIPPED", lastError: params.note },
  });
}

/**
 * Sprint 8 adaptive recovery: appends a freshly AI-proposed set of
 * replacement steps after the task's current highest step order, using
 * the exact same `buildStepCreateInputs`/approval-request logic as the
 * original plan — a replanned step is held to the identical fixed action
 * catalog and the identical sensitive-task approval override as any
 * other step. Returns the newly created steps in order.
 */
export async function appendReplannedSteps(params: {
  taskId: string;
  sensitive: boolean;
  steps: StructuredPlanStep[];
}): Promise<TaskStep[]> {
  const { taskId, sensitive, steps } = params;

  return prisma.$transaction(async (tx) => {
    const highest = await tx.taskStep.aggregate({ where: { taskId }, _max: { order: true } });
    const startOrder = highest._max.order ?? 0;

    await tx.taskStep.createMany({
      data: buildStepCreateInputs(taskId, steps, { startOrder, sensitive, isReplanned: true }),
    });

    const createdSteps = await tx.taskStep.findMany({
      where: { taskId, order: { gt: startOrder } },
      orderBy: { order: "asc" },
    });

    const stepsNeedingApproval = steps
      .map((step, index) => ({ step, stepRow: createdSteps[index] }))
      .filter(({ step }) => sensitive || step.requiresApproval);
    if (stepsNeedingApproval.length > 0) {
      await tx.approvalRequest.createMany({
        data: stepsNeedingApproval.map(({ step, stepRow }) => ({
          taskId,
          taskStepId: stepRow.id,
          title: `Approve: ${step.description}`,
          description: "NEXUS will not proceed with this automatically-revised step until it is approved.",
          status: "PENDING",
        })),
      });
    }

    return createdSteps.map(toTaskStepDto);
  });
}

/**
 * Sprint 8 adaptive recovery: records one replan attempt (accepted or
 * not) as its own append-only `TaskReplan` row, and atomically bumps
 * `Task.replanCount` — the one counter that bounds how many times a task
 * may be automatically revised, checked by
 * taskOrchestratorService.ts#attemptReplan before this is ever called.
 */
export async function recordReplan(params: {
  taskId: string;
  atStepOrder: number;
  reason: string;
  previousSteps: string[];
  newSteps: string[];
  accepted: boolean;
}): Promise<TaskReplan> {
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.taskReplan.create({
      data: {
        taskId: params.taskId,
        atStepOrder: params.atStepOrder,
        reason: params.reason,
        previousSteps: params.previousSteps,
        newSteps: params.newSteps,
        accepted: params.accepted,
      },
    });
    await tx.task.update({ where: { id: params.taskId }, data: { replanCount: { increment: 1 } } });
    return created;
  });
  return toTaskReplanDto(row);
}
