import { App, TFile, TFolder, normalizePath } from "obsidian";
import { GeminiTurboSettings, ToolExecutionResult, UsageStats } from "../types";

export interface ChatTranscriptEntry {
  role: "user" | "model";
  text: string;
  thoughts?: string;
  tools?: ToolExecutionResult[];
  timestamp: string;
}

export class SessionService {
  constructor(
    private app: App,
    private getSettings: () => GeminiTurboSettings
  ) {}

  private async ensureFolder(folderPath: string): Promise<void> {
    const norm = normalizePath(folderPath);
    if (!norm) return;
    const parts = norm.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) {
        await this.app.vault.createFolder(cur);
      }
    }
  }

  async saveSession(
    sessionId: string,
    title: string,
    entries: ChatTranscriptEntry[],
    stats: UsageStats
  ): Promise<string | null> {
    const settings = this.getSettings();
    if (!settings.saveSessions || entries.length === 0) return null;

    const folder = normalizePath(`${settings.historyFolder}/Agent-Sessions`);
    await this.ensureFolder(folder);

    const safeTitle = title
      .replace(/[\\/:*?"<>|]/g, "-")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60);
    const datePrefix = new Date().toISOString().slice(0, 10);
    const path = normalizePath(`${folder}/${datePrefix} ${safeTitle || sessionId}.md`);

    const lines: string[] = [
      "---",
      `session_id: ${sessionId}`,
      `type: agent-session`,
      `model: ${settings.models.chat}`,
      `requests: ${stats.requests}`,
      `prompt_tokens: ${stats.promptTokens}`,
      `cached_tokens: ${stats.cachedTokens}`,
      `output_tokens: ${stats.outputTokens}`,
      `parallel_calls_saved: ${stats.parallelBatchesSaved}`,
      `updated: ${new Date().toISOString()}`,
      "---",
      `# ${title || "Agent Session"}`,
      ""
    ];

    for (const entry of entries) {
      if (entry.role === "user") {
        lines.push(`## ${settings.userName || "User"}`);
        lines.push(`> [!user]+\n> ${entry.text.replace(/\n/g, "\n> ")}`);
        lines.push("");
      } else {
        if (entry.tools && entry.tools.length > 0) {
          lines.push("> [!tools]- Parallel Tool Execution");
          for (const t of entry.tools) {
            const status = t.success ? "ok" : `error: ${t.error}`;
            lines.push(`> - \`${t.toolName}\` (${t.durationMs}ms) → ${status}`);
          }
          lines.push("");
        }
        lines.push("## Model");
        lines.push(entry.text);
        if (entry.thoughts) {
          lines.push("");
          lines.push(`> [!reasoning]- Reasoning\n> ${entry.thoughts.replace(/\n/g, "\n> ")}`);
        }
        lines.push("");
      }
    }

    const content = lines.join("\n");
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
    } else {
      await this.app.vault.create(path, content);
    }
    return path;
  }

  async listCustomPrompts(): Promise<Array<{ name: string; path: string; content: string }>> {
    const settings = this.getSettings();
    const folders = [
      normalizePath(`${settings.historyFolder}/Prompts`),
      "gemini-scribe/Prompts"
    ];
    const seen = new Set<string>();
    const results: Array<{ name: string; path: string; content: string }> = [];

    for (const folderPath of folders) {
      const folder = this.app.vault.getAbstractFileByPath(folderPath);
      if (!(folder instanceof TFolder)) continue;
      for (const child of folder.children) {
        if (child instanceof TFile && child.extension === "md" && !seen.has(child.basename)) {
          seen.add(child.basename);
          results.push({
            name: child.basename,
            path: child.path,
            content: await this.app.vault.cachedRead(child)
          });
        }
      }
    }
    return results;
  }

  async listSessions(): Promise<TFile[]> {
    const settings = this.getSettings();
    const folders = [
      normalizePath(`${settings.historyFolder}/Agent-Sessions`),
      "gemini-scribe/Agent-Sessions"
    ];
    const files: TFile[] = [];
    for (const fp of folders) {
      const folder = this.app.vault.getAbstractFileByPath(fp);
      if (folder instanceof TFolder) {
        for (const ch of folder.children) {
          if (ch instanceof TFile && ch.extension === "md") files.push(ch);
        }
      }
    }
    return files.sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  async loadSessionEntries(file: TFile): Promise<ChatTranscriptEntry[]> {
    const raw = await this.app.vault.cachedRead(file);
    const entries: ChatTranscriptEntry[] = [];
    const blocks = raw.split(/\n(?=## )/);
    for (const block of blocks) {
      if (block.startsWith("## Model")) {
        const body = block.replace(/^## Model\n+/, "").replace(/\n> \[!reasoning\][\s\S]*$/m, "").trim();
        if (body) entries.push({ role: "model", text: body, timestamp: "" });
      } else if (block.startsWith("## ")) {
        const body = block
          .replace(/^## [^\n]+\n+/, "")
          .replace(/^> \[!user\]\+\n/m, "")
          .replace(/^> /gm, "")
          .trim();
        if (body) entries.push({ role: "user", text: body, timestamp: "" });
      }
    }
    return entries;
  }
}
