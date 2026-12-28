import { App, Notice, TFile, normalizePath } from "obsidian";
import { GeminiTurboSettings, ScheduledTaskConfig } from "../types";
import { AgentRunner } from "./agentRunner";
import { computeNextRun, isTaskDue } from "./schedulerHelpers";

export { computeNextRun, isTaskDue };

const MAX_CONSECUTIVE_FAILURES = 3;

export class SchedulerService {
  private runningIds = new Set<string>();
  private tickInProgress = false;

  constructor(
    private app: App,
    private runner: AgentRunner,
    private getSettings: () => GeminiTurboSettings,
    private saveSettings: () => Promise<void>,
    private hasApiKey: () => boolean = () => true
  ) {}

  async checkDueTasks(): Promise<void> {
    if (this.tickInProgress) return;
    this.tickInProgress = true;
    try {
      const settings = this.getSettings();
      if (!this.hasApiKey()) return;
      const now = Date.now();
      const dueTasks = settings.scheduledTasks.filter((t) => isTaskDue(t, now));
      for (const task of dueTasks) {
        await this.runTask(task.id, false);
      }
    } finally {
      this.tickInProgress = false;
    }
  }

  async runTask(taskId: string, manual = true): Promise<void> {
    const settings = this.getSettings();
    const task = settings.scheduledTasks.find((t) => t.id === taskId);
    if (!task) return;
    if (this.runningIds.has(taskId)) {
      if (manual) new Notice(`Task "${task.name}" is already running.`);
      return;
    }

    this.runningIds.add(taskId);
    const startMs = Date.now();
    if (manual) new Notice(`Running scheduled task: ${task.name}...`);

    try {
      const result = await this.runner.runTurn({
        userMessage: `[Scheduled Task: ${task.name}]\n\n${task.prompt}`,
        history: [],
        modelOverride: task.model || settings.models.chat
      });

      task.lastRunAt = Date.now();
      task.nextRunAt = computeNextRun(task.lastRunAt, task.intervalMinutes);
      task.consecutiveFailures = 0;
      task.lastStatus = "ok";
      task.lastError = undefined;
      await this.saveSettings();

      await this.saveRunLog(task, result.finalText, result.stats.requests, result.stats.toolCalls, Date.now() - startMs);
      if (manual) new Notice(`Scheduled task "${task.name}" completed.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      task.lastRunAt = Date.now();
      task.nextRunAt = computeNextRun(task.lastRunAt, task.intervalMinutes);
      task.consecutiveFailures = (task.consecutiveFailures ?? 0) + 1;
      task.lastStatus = "error";
      task.lastError = message;

      if (task.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        task.enabled = false;
        new Notice(`Scheduled task "${task.name}" paused after ${MAX_CONSECUTIVE_FAILURES} errors: ${message}`);
      } else if (manual) {
        new Notice(`Scheduled task "${task.name}" failed: ${message}`);
      }
      await this.saveSettings();
    } finally {
      this.runningIds.delete(taskId);
    }
  }

  private async saveRunLog(
    task: ScheduledTaskConfig,
    output: string,
    requests: number,
    toolCalls: number,
    durationMs: number
  ): Promise<void> {
    const settings = this.getSettings();
    if (!settings.saveSessions) return;

    const folder = normalizePath(`${settings.historyFolder}/Scheduled-Tasks/Runs`);
    const parts = folder.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        await this.app.vault.createFolder(cur);
      }
    }

    const safeName = task.name.replace(/[\\/:*?"<>|]/g, "-").trim() || task.id;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const path = normalizePath(`${folder}/${stamp} ${safeName}.md`);

    const content = [
      "---",
      `task_id: ${task.id}`,
      `task_name: "${task.name.replace(/"/g, '\\"')}"`,
      `ran_at: ${new Date().toISOString()}`,
      `requests: ${requests}`,
      `tool_calls: ${toolCalls}`,
      `duration_ms: ${durationMs}`,
      "---",
      `# ${task.name}`,
      "",
      output || "(No text output)"
    ].join("\n");

    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
    } else {
      await this.app.vault.create(path, content);
    }
  }
}
