import { useEffect, useState } from "react";
import { PageHeader } from "../components/PageHeader";
import { Card } from "../components/Card";
import { EmptyState } from "../components/EmptyState";
import { TaskDetailView } from "../components/TaskDetailView";
import { useNexusQuery } from "../hooks/useNexusQuery";
import { requireNexusBridge } from "../lib/nexusBridge";
import { TASK_STATUS_LABEL } from "../lib/taskLabels";
import type { TaskDetail } from "@shared/types/models";

interface TasksProps {
  /** Set by App.tsx when the user clicks "View plan" in the assistant chat. */
  focusTaskId?: string | null;
  onFocusHandled?: () => void;
}

const ACTIVE_TASK_POLL_INTERVAL_MS = 3000;

export function Tasks({ focusTaskId, onFocusHandled }: TasksProps) {
  const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
  const tasksQuery = useNexusQuery(() => requireNexusBridge().tasks.list(), [tasksRefreshKey]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [actionPending, setActionPending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Jump to a task opened from the assistant chat.
  useEffect(() => {
    if (focusTaskId) {
      setSelectedId(focusTaskId);
      onFocusHandled?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTaskId]);

  // Default to the most recent task once the list loads, if nothing is selected yet.
  useEffect(() => {
    if (!selectedId && tasksQuery.data && tasksQuery.data.length > 0) {
      setSelectedId(tasksQuery.data[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasksQuery.data]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setActionError(null);
    // Same reasoning as useNexusQuery.ts: go through a resolved-promise
    // chain so a missing bridge (requireNexusBridge() throwing) lands in
    // `.catch()` below instead of escaping this effect uncaught.
    Promise.resolve()
      .then(() => requireNexusBridge().tasks.get({ taskId: selectedId }))
      .then((loaded) => {
        if (!cancelled) setDetail(loaded);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setDetailError(err instanceof Error ? err.message : "Unable to load task.");
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // While the selected task is actually running, poll for live progress —
  // the orchestrator updates the database as each step executes, so this
  // reflects real execution state, never simulated activity.
  useEffect(() => {
    if (!selectedId || detail?.status !== "RUNNING") return;
    let cancelled = false;
    const interval = setInterval(() => {
      Promise.resolve()
        .then(() => requireNexusBridge().tasks.get({ taskId: selectedId }))
        .then((loaded) => {
          if (cancelled) return;
          setDetail((prev) => {
            // Bump the sidebar list's refresh key only when something
            // the list itself displays (status/approval count) actually
            // changed — avoids refetching the whole list every tick.
            if (!prev || prev.status !== loaded.status || prev.pendingApprovalCount !== loaded.pendingApprovalCount) {
              setTasksRefreshKey((k) => k + 1);
            }
            return loaded;
          });
        })
        .catch(() => undefined);
    }, ACTIVE_TASK_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [selectedId, detail?.status]);

  async function refreshAfterAction(taskId: string) {
    const loaded = await requireNexusBridge().tasks.get({ taskId });
    setDetail(loaded);
    setTasksRefreshKey((k) => k + 1);
  }

  async function handleRun() {
    if (!selectedId) return;
    setActionPending(true);
    setActionError(null);
    try {
      await requireNexusBridge().tasks.run({ taskId: selectedId });
      await refreshAfterAction(selectedId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not start this task.");
    } finally {
      setActionPending(false);
    }
  }

  async function handleCancel() {
    if (!selectedId) return;
    setActionPending(true);
    setActionError(null);
    try {
      await requireNexusBridge().tasks.cancel({ taskId: selectedId });
      await refreshAfterAction(selectedId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not stop this task.");
    } finally {
      setActionPending(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Tasks"
        description="Plans NEXUS has proposed from conversation. Nothing runs on its own — start or resume a task explicitly, and NEXUS executes it step by step, verifying as it goes."
      />

      {tasksQuery.loading ? (
        <Card>
          <p className="text-sm text-nexus-text-faint">Loading…</p>
        </Card>
      ) : tasksQuery.error ? (
        <Card>
          <p className="text-sm text-nexus-danger">Unable to load tasks.</p>
          <p className="mt-1 text-xs text-nexus-text-muted">{tasksQuery.error}</p>
        </Card>
      ) : tasksQuery.data && tasksQuery.data.length > 0 ? (
        <>
          <div className="mb-4 flex flex-wrap gap-4 text-xs text-nexus-text-faint">
            {(["PENDING", "RUNNING", "PAUSED", "COMPLETED", "FAILED"] as const).map((status) => {
              const count = tasksQuery.data!.filter((t) => t.status === status).length;
              if (count === 0) return null;
              return (
                <span key={status}>
                  <span className="font-medium text-nexus-text">{count}</span> {TASK_STATUS_LABEL[status].toLowerCase()}
                </span>
              );
            })}
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[320px_1fr]">
          <Card className="p-0">
            <ul className="divide-y divide-nexus-border">
              {tasksQuery.data.map((task) => {
                const isSelected = task.id === selectedId;
                return (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(task.id)}
                      className={[
                        "block w-full px-4 py-3 text-left transition-colors",
                        isSelected ? "bg-nexus-accent-muted" : "hover:bg-nexus-surface-raised",
                      ].join(" ")}
                    >
                      <p className="truncate text-sm text-nexus-text">{task.title}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-nexus-text-faint">
                        <span>{TASK_STATUS_LABEL[task.status]}</span>
                        {task.sensitive ? (
                          <span className="text-nexus-danger">Sensitive</span>
                        ) : null}
                        {task.pendingApprovalCount > 0 ? (
                          <span className="text-nexus-warning">
                            {task.pendingApprovalCount} awaiting approval
                          </span>
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Card>

          <Card>
            {detailLoading ? (
              <p className="text-sm text-nexus-text-faint">Loading task…</p>
            ) : detailError ? (
              <p className="text-sm text-nexus-danger">{detailError}</p>
            ) : detail ? (
              <TaskDetailView
                task={detail}
                onRun={handleRun}
                onCancel={handleCancel}
                actionPending={actionPending}
                actionError={actionError}
              />
            ) : (
              <EmptyState title="Select a task" description="Choose a task from the list to see its plan." />
            )}
          </Card>
          </div>
        </>
      ) : (
        <Card>
          <EmptyState
            title="No tasks yet"
            description="Ask NEXUS to do something in the assistant panel — a proposed task and its steps will show up here before anything runs."
          />
        </Card>
      )}
    </div>
  );
}
