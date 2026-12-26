import { ScheduledTaskConfig } from "../types";

export function computeNextRun(fromMs: number, intervalMinutes: number): number {
  const safeMinutes = Math.max(1, intervalMinutes);
  return fromMs + safeMinutes * 60_000;
}

export function isTaskDue(task: ScheduledTaskConfig, nowMs: number): boolean {
  if (!task.enabled) return false;
  if (task.nextRunAt === undefined) return true;
  return nowMs >= task.nextRunAt;
}
