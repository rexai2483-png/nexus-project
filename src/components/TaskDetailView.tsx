import type { TaskDetail, TaskStepStatus } from "@shared/types/models";
import { TASK_STATUS_LABEL, TASK_STEP_STATUS_LABEL } from "../lib/taskLabels";
import { StatusDot } from "./StatusDot";

function formatTimestamp(value: string): string {
  return new Date(value).toLocaleString();
}

const STEP_STATUS_TONE: Record<TaskStepStatus, "success" | "warning" | "danger" | "neutral"> = {
  PENDING: "neutral",
  RUNNING: "warning",
  AWAITING_APPROVAL: "warning",
  COMPLETED: "success",
  FAILED: "danger",
  SKIPPED: "neutral",
};

interface TaskDetailViewProps {
  task: TaskDetail;
  /** Omit to render a read-only view (e.g. inside a chat bubble) with no run controls. */
  onRun?: () => void;
  onCancel?: () => void;
  actionPending?: boolean;
  actionError?: string | null;
}

export function TaskDetailView({ task, onRun, onCancel, actionPending, actionError }: TaskDetailViewProps) {
  const canRun = task.status === "PENDING" || task.status === "PAUSED" || task.status === "FAILED";
  const canCancel = task.status === "RUNNING" || task.status === "PAUSED";
  const runLabel = task.status === "PENDING" ? "Start execution" : task.status === "PAUSED" ? "Resume" : "Run again";

  // Sprint 9 multi-application workflow overview: the step the
  // orchestrator would act on (or is acting on) next — the same
  // "first non-terminal step" rule taskOrchestratorService.ts's
  // executeTaskLoop uses — gives the dashboard a real "what is NEXUS
  // doing right now" answer instead of just a bare task status.
  const currentStep = task.steps.find((s) => s.status !== "COMPLETED" && s.status !== "SKIPPED");
  const completedStepCount = task.steps.filter((s) => s.status === "COMPLETED").length;
  const isActive = task.status === "RUNNING" || task.status === "PAUSED";
  // Distinct stage labels in plan order, for the "stages" progress list —
  // a stage counts as done once every one of its steps has completed.
  const stages = Array.from(new Set(task.steps.map((s) => s.stage).filter((s): s is string => Boolean(s))));
  const stageDone = (stageLabel: string) => task.steps.filter((s) => s.stage === stageLabel).every((s) => s.status === "COMPLETED");

  return (
    <div>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-base font-medium text-nexus-text">{task.title}</h3>
            {task.sensitive ? (
              <span className="rounded border border-nexus-danger/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-nexus-danger">
                Sensitive
              </span>
            ) : null}
          </div>
          {task.objective ? (
            <p className="mt-1 text-sm text-nexus-text-muted">{task.objective}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <StatusDot
            tone={task.pendingApprovalCount > 0 ? "warning" : task.status === "FAILED" ? "danger" : task.status === "COMPLETED" ? "success" : "neutral"}
            label={TASK_STATUS_LABEL[task.status]}
          />
          {onRun || onCancel ? (
            <div className="flex gap-2">
              {onRun && canRun ? (
                <button
                  type="button"
                  onClick={onRun}
                  disabled={actionPending}
                  className="rounded-md bg-nexus-accent px-3 py-1.5 text-xs font-medium text-white transition-opacity disabled:opacity-40"
                >
                  {runLabel}
                </button>
              ) : null}
              {onCancel && canCancel ? (
                <button
                  type="button"
                  onClick={onCancel}
                  disabled={actionPending}
                  className="rounded-md border border-nexus-border px-3 py-1.5 text-xs text-nexus-text-muted transition-colors hover:text-nexus-text disabled:opacity-40"
                >
                  Stop
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {actionError ? <p className="mt-2 text-xs text-nexus-danger">{actionError}</p> : null}

      {/* Sprint 9: minimal multi-application workflow overview — overall
          progress, the current stage/application, and which stages are
          outstanding. Only shown while there's something active/upcoming
          to report; terminal states already get their own completion
          summary below. */}
      {isActive && (currentStep || stages.length > 0) ? (
        <div className="mt-4 rounded-md border border-nexus-border bg-nexus-bg p-3 text-sm">
          <p className="text-[11px] uppercase tracking-wide text-nexus-text-faint">
            Workflow progress · {completedStepCount}/{task.steps.length} steps
          </p>
          {currentStep ? (
            <p className="mt-1 text-nexus-text-muted">
              {task.status === "PAUSED" ? "Waiting to continue: " : "Working on: "}
              {currentStep.stage ? <span className="text-nexus-text">{currentStep.stage}</span> : currentStep.description}
              {currentStep.requiredApp ? <span className="text-nexus-text-faint"> · application: {currentStep.requiredApp}</span> : null}
            </p>
          ) : null}
          {stages.length > 0 ? (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {stages.map((stageLabel) => (
                <span
                  key={stageLabel}
                  className={[
                    "rounded border px-2 py-0.5 text-[11px]",
                    stageDone(stageLabel)
                      ? "border-nexus-accent/40 text-nexus-accent"
                      : "border-nexus-border text-nexus-text-faint",
                  ].join(" ")}
                >
                  {stageDone(stageLabel) ? "✓ " : ""}
                  {stageLabel}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {task.status === "FAILED" && task.lastError ? (
        <div className="mt-4 rounded-md border border-nexus-danger/40 bg-nexus-danger/10 p-3">
          <p className="text-[11px] uppercase tracking-wide text-nexus-danger">Failed</p>
          <p className="mt-1 text-sm text-nexus-text-muted">{task.lastError}</p>
        </div>
      ) : null}

      {/* Sprint 8 completion intelligence: shown on every terminal status,
          and deliberately distinct in tone from the plain status dot above
          — a COMPLETED task that NEXUS could not independently verify gets
          an amber notice here, never a plain "all good" green. */}
      {task.completionSummary && (task.status === "COMPLETED" || task.status === "FAILED" || task.status === "CANCELLED") ? (
        <div
          className={[
            "mt-4 rounded-md border p-3",
            task.status === "COMPLETED" && !task.fullyVerified
              ? "border-nexus-warning/40 bg-nexus-warning/10"
              : "border-nexus-border bg-nexus-bg",
          ].join(" ")}
        >
          <p
            className={[
              "text-[11px] uppercase tracking-wide",
              task.status === "COMPLETED" && !task.fullyVerified ? "text-nexus-warning" : "text-nexus-text-faint",
            ].join(" ")}
          >
            {task.status === "COMPLETED" ? (task.fullyVerified ? "Completed — verified" : "Completed — not independently verified") : "Outcome"}
          </p>
          <p className="mt-1 text-sm text-nexus-text-muted">{task.completionSummary}</p>
        </div>
      ) : null}

      {task.status === "PAUSED" ? (
        <div className="mt-4 rounded-md border border-nexus-warning/40 bg-nexus-warning/10 p-3">
          <p className="text-sm text-nexus-text-muted">
            Paused — waiting on an approval decision on the Agent page before it can continue. NEXUS automatically
            continues from here as soon as that approval is decided; use &ldquo;Resume&rdquo; below only if it doesn&rsquo;t.
          </p>
        </div>
      ) : null}

      <dl className="mt-4 grid grid-cols-2 gap-y-2 text-xs text-nexus-text-faint">
        <dt>Created</dt>
        <dd className="text-right text-nexus-text-muted">{formatTimestamp(task.createdAt)}</dd>
        <dt>Pending approvals</dt>
        <dd className="text-right text-nexus-text-muted">{task.pendingApprovalCount}</dd>
        {task.replanCount > 0 ? (
          <>
            <dt>Plan revisions</dt>
            <dd className="text-right text-nexus-text-muted">
              {task.replanCount} of {task.maxReplans} allowed
            </dd>
          </>
        ) : null}
      </dl>

      {task.instruction ? (
        <div className="mt-4 rounded-md border border-nexus-border bg-nexus-bg p-3">
          <p className="text-[11px] uppercase tracking-wide text-nexus-text-faint">Original instruction</p>
          <p className="mt-1 text-sm text-nexus-text-muted">“{task.instruction}”</p>
        </div>
      ) : null}

      {task.assumptions.length > 0 ? (
        <div className="mt-4 rounded-md border border-nexus-border bg-nexus-bg p-3">
          <p className="text-[11px] uppercase tracking-wide text-nexus-text-faint">
            What NEXUS assumed (not something you asked for)
          </p>
          <ul className="mt-1 list-inside list-disc space-y-1 text-sm text-nexus-text-muted">
            {task.assumptions.map((assumption, index) => (
              <li key={`${index}-${assumption}`}>{assumption}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Sprint 9 cross-application information transfer: only the NAMES
          of values NEXUS copied between applications are ever shown here
          — never the actual content (see Task.capturedDataKeys's doc
          comment in shared/types/models.ts). */}
      {task.capturedDataKeys.length > 0 ? (
        <div className="mt-4 rounded-md border border-nexus-border bg-nexus-bg p-3">
          <p className="text-[11px] uppercase tracking-wide text-nexus-text-faint">
            Information NEXUS carried between applications
          </p>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {task.capturedDataKeys.map((key) => (
              <span key={key} className="rounded border border-nexus-border px-2 py-0.5 text-xs text-nexus-text-muted">
                {key}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      <div className="mt-5">
        <p className="mb-2 text-xs font-medium uppercase tracking-wide text-nexus-text-faint">
          Proposed steps · {task.steps.length}
        </p>
        <ol className="space-y-2">
          {task.steps.map((step) => (
            <li
              key={step.id}
              className="rounded-md border border-nexus-border bg-nexus-bg p-3 text-sm"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex gap-3">
                  <span className="mt-0.5 text-xs text-nexus-text-faint">{step.order}.</span>
                  <span className="text-nexus-text">{step.description}</span>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <StatusDot tone={STEP_STATUS_TONE[step.status]} label={TASK_STEP_STATUS_LABEL[step.status]} />
                  {step.isReplanned ? (
                    <span className="rounded border border-nexus-accent/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-nexus-accent">
                      Added by replanning
                    </span>
                  ) : null}
                  {step.requiresApproval ? (
                    <span className="rounded border border-nexus-warning/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-nexus-warning">
                      Needs approval
                    </span>
                  ) : null}
                  {step.stage ? (
                    <span className="rounded border border-nexus-border px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-nexus-text-faint">
                      {step.stage}
                    </span>
                  ) : null}
                </div>
              </div>
              {step.actionKind || step.expectedOutcome || step.attemptCount > 0 || step.lastError || step.observation || step.alternativeActionKind || step.requiredApp ? (
                <div className="mt-2 ml-5 space-y-1 border-l border-nexus-border pl-3 text-[11px] text-nexus-text-faint">
                  {step.actionKind ? <p>Action: {step.actionKind}</p> : <p>No executable action — informational only.</p>}
                  {step.requiredApp ? <p>Requires application: {step.requiredApp}</p> : null}
                  {step.expectedOutcome ? <p>Expected: {step.expectedOutcome}</p> : null}
                  {step.alternativeActionKind ? <p>Pre-approved fallback: {step.alternativeActionKind}</p> : null}
                  {step.observation ? <p>Observed: {step.observation}</p> : null}
                  {step.attemptCount > 1 ? <p>Attempts: {step.attemptCount}</p> : null}
                  {step.lastError ? <p className="text-nexus-danger">{step.lastError}</p> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      </div>

      {task.replans && task.replans.length > 0 ? (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-nexus-text-faint">
            Why NEXUS changed its plan · {task.replans.length}
          </p>
          <ol className="space-y-2">
            {task.replans.map((replan) => (
              <li key={replan.id} className="rounded-md border border-nexus-border bg-nexus-bg p-3 text-sm">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-nexus-text">After step {replan.atStepOrder}</span>
                  <span
                    className={[
                      "rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide",
                      replan.accepted ? "border border-nexus-accent/40 text-nexus-accent" : "border border-nexus-text-faint/40 text-nexus-text-faint",
                    ].join(" ")}
                  >
                    {replan.accepted ? "Revised" : "No change applied"}
                  </span>
                </div>
                <p className="mt-1 text-nexus-text-muted">{replan.reason}</p>
                {replan.accepted && replan.newSteps.length > 0 ? (
                  <p className="mt-1 text-[11px] text-nexus-text-faint">
                    New steps: {replan.newSteps.join("; ")}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {task.requiredResources.length > 0 ? (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-nexus-text-faint">
            Required applications / resources
          </p>
          <div className="flex flex-wrap gap-1.5">
            {task.requiredResources.map((resource) => (
              <span
                key={resource}
                className="rounded border border-nexus-border px-2 py-0.5 text-xs text-nexus-text-muted"
              >
                {resource}
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {task.risks.length > 0 ? (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-nexus-text-faint">Risks</p>
          <ul className="list-inside list-disc space-y-1 text-sm text-nexus-text-muted">
            {task.risks.map((risk) => (
              <li key={risk}>{risk}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {task.completionCriteria ? (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-nexus-text-faint">
            Completion criteria
          </p>
          <p className="text-sm text-nexus-text-muted">{task.completionCriteria}</p>
        </div>
      ) : null}

      {task.deliverables.length > 0 ? (
        <div className="mt-5">
          <p className="mb-2 text-xs font-medium uppercase tracking-wide text-nexus-text-faint">
            {task.status === "COMPLETED" ? "Deliverables" : "Expected deliverables"}
          </p>
          <ul className="list-inside list-disc space-y-1 text-sm text-nexus-text-muted">
            {task.deliverables.map((deliverable) => (
              <li key={deliverable}>{deliverable}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
