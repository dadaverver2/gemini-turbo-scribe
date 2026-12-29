import { ItemView, MarkdownRenderer, Notice, TFile, TFolder, WorkspaceLeaf } from "obsidian";
import { AgentRunner } from "../services/agentRunner";
import { BatchUndoManager } from "../services/batchUndo";
import { ChatTranscriptEntry, SessionService } from "../services/sessionService";
import { GeminiContent, GeminiTurboSettings, ToolCallItem, ToolExecutionResult, UsageStats } from "../types";
import { BatchWriteConfirmModal, FileSuggestModal, SessionSuggestModal } from "./modals";

export const VIEW_TYPE_TURBO_AGENT = "gemini-turbo-agent-view";

export class TurboAgentView extends ItemView {
  private history: GeminiContent[] = [];
  private transcript: ChatTranscriptEntry[] = [];
  private attachedPaths = new Set<string>();
  private includeActiveNote = false;
  private selectedCustomPrompt = "";
  private sessionId = `gts_${Date.now()}`;
  private sessionTitle = "";
  private abortController: AbortController | null = null;
  private totalStats: UsageStats = {
    promptTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    requests: 0,
    toolCalls: 0,
    parallelBatchesSaved: 0,
    savedTokensEstimate: 0
  };

  private messagesEl!: HTMLElement;
  private statsEl!: HTMLElement;
  private retryBannerEl!: HTMLElement;
  private autocompleteEl!: HTMLElement;
  private chipsEl!: HTMLElement;
  private inputEl!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private stopBtn!: HTMLButtonElement;
  private undoBtn!: HTMLButtonElement;
  private modelSelect!: HTMLSelectElement;
  private promptSelect!: HTMLSelectElement;
  private customPrompts: Array<{ name: string; path: string; content: string }> = [];

  constructor(
    leaf: WorkspaceLeaf,
    private runner: AgentRunner,
    private sessionService: SessionService,
    private batchUndo: BatchUndoManager,
    private getSettings: () => GeminiTurboSettings,
    private onSaveSettings: (patch: Partial<GeminiTurboSettings>) => Promise<void>
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE_TURBO_AGENT;
  }

  getDisplayText(): string {
    return "Gemini Turbo";
  }

  getIcon(): string {
    return "zap";
  }

  async onOpen(): Promise<void> {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("gts-view");

    // Header
    const header = root.createDiv({ cls: "gts-header" });
    const titleRow = header.createDiv({ cls: "gts-header-row" });
    titleRow.createSpan({ text: "Gemini Turbo", cls: "gts-title" });

    const actions = titleRow.createDiv({ cls: "gts-header-actions" });
    this.modelSelect = actions.createEl("select", { cls: "gts-model-select" });
    this.populateModels();
    this.modelSelect.addEventListener("change", () => {
      const settings = this.getSettings();
      void this.onSaveSettings({
        models: { ...settings.models, chat: this.modelSelect.value }
      });
    });

    const newBtn = actions.createEl("button", { text: "New", cls: "gts-btn-small" });
    newBtn.addEventListener("click", () => this.resetSession());

    const loadBtn = actions.createEl("button", { text: "History", cls: "gts-btn-small" });
    loadBtn.addEventListener("click", () => {
      void (async () => {
        const sessions = await this.sessionService.listSessions();
        if (sessions.length === 0) {
          new Notice("No saved agent sessions found.");
          return;
        }
        new SessionSuggestModal(this.app, sessions, (file) => {
          void this.loadSavedSession(file);
        }).open();
      })();
    });

    const promptRow = header.createDiv({ cls: "gts-header-row" });
    this.promptSelect = promptRow.createEl("select", { cls: "gts-prompt-select" });
    this.promptSelect.addEventListener("change", () => {
      this.selectedCustomPrompt = this.promptSelect.value;
    });
    void this.populatePrompts();

    // Stats HUD
    this.statsEl = header.createDiv({ cls: "gts-stats-bar" });
    this.renderStats();

    // Retry cooldown banner
    this.retryBannerEl = header.createDiv({ cls: "gts-retry-banner gts-hidden" });

    // Messages
    this.messagesEl = root.createDiv({ cls: "gts-messages" });
    this.renderEmptyState();

    // Context chips
    this.chipsEl = root.createDiv({ cls: "gts-chips-bar" });
    this.renderChips();

    // Composer
    const composer = root.createDiv({ cls: "gts-composer" });
    this.autocompleteEl = composer.createDiv({ cls: "gts-autocomplete gts-hidden" });
    this.inputEl = composer.createEl("textarea", {
      cls: "gts-input",
      attr: { placeholder: "Ask anything... (@ attach file/folder, / prompt, Enter to send)", rows: "3" }
    });
    this.inputEl.addEventListener("input", () => this.handleAutocomplete());
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        this.autocompleteEl.addClass("gts-hidden");
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.autocompleteEl.addClass("gts-hidden");
        void this.handleSend();
      }
    });

    const btnRow = composer.createDiv({ cls: "gts-composer-actions" });
    const leftBtns = btnRow.createDiv({ cls: "gts-composer-right" });
    const attachBtn = leftBtns.createEl("button", { text: "+ Attach", cls: "gts-btn-small" });
    attachBtn.addEventListener("click", () => {
      new FileSuggestModal(this.app, (file) => {
        this.attachedPaths.add(file.path);
        this.renderChips();
      }).open();
    });

    this.undoBtn = leftBtns.createEl("button", { text: "Undo Batch", cls: "gts-btn-small gts-hidden" });
    this.undoBtn.addEventListener("click", () => {
      void (async () => {
        const restored = await this.batchUndo.undoLastBatch(this.app);
        this.updateUndoButton();
        if (restored > 0) {
          new Notice(`Restored ${restored} file(s) from last batch.`);
        }
      })();
    });

    const rightBtns = btnRow.createDiv({ cls: "gts-composer-right" });
    this.stopBtn = rightBtns.createEl("button", { text: "Stop", cls: "gts-btn-small gts-hidden" });
    this.stopBtn.addEventListener("click", () => this.abortController?.abort());

    this.sendBtn = rightBtns.createEl("button", { text: "Send", cls: "mod-cta gts-btn-small" });
    this.sendBtn.addEventListener("click", () => void this.handleSend());
  }

  private updateUndoButton(): void {
    if (!this.undoBtn) return;
    if (this.batchUndo.hasUndo()) {
      this.undoBtn.removeClass("gts-hidden");
      this.undoBtn.setText(`Undo Batch (${this.batchUndo.getCount()})`);
    } else {
      this.undoBtn.addClass("gts-hidden");
    }
  }

  public async populatePrompts(): Promise<void> {
    if (!this.promptSelect) return;
    this.customPrompts = await this.sessionService.listCustomPrompts();
    this.promptSelect.empty();
    this.promptSelect.createEl("option", { value: "", text: "Default Assistant" });
    for (const p of this.customPrompts) {
      this.promptSelect.createEl("option", { value: p.content, text: `Prompt: ${p.name}` });
    }
  }

  private async loadSavedSession(file: TFile): Promise<void> {
    const entries = await this.sessionService.loadSessionEntries(file);
    if (entries.length === 0) {
      new Notice("Could not parse messages from that session.");
      return;
    }
    this.resetSession();
    this.sessionTitle = file.basename;
    this.messagesEl.empty();
    for (const entry of entries) {
      if (entry.role === "user") {
        this.appendMessageBubble("user", entry.text);
        this.history.push({ role: "user", parts: [{ text: entry.text }] });
      } else {
        const body = this.appendMessageBubble("model", "");
        void MarkdownRenderer.render(this.app, entry.text, body, "", this);
        this.history.push({ role: "model", parts: [{ text: entry.text }] });
      }
      this.transcript.push(entry);
    }
    new Notice(`Loaded session: ${file.basename}`);
  }

  public populateModels(): void {
    if (!this.modelSelect) return;
    const settings = this.getSettings();
    this.modelSelect.empty();
    for (const m of settings.cachedModels) {
      if (m.supportsImage) continue;
      const opt = this.modelSelect.createEl("option", { value: m.id, text: m.label });
      if (m.id === settings.models.chat) opt.selected = true;
    }
  }

  public resetSession(): void {
    this.abortController?.abort();
    this.history = [];
    this.transcript = [];
    this.attachedPaths.clear();
    this.sessionId = `gts_${Date.now()}`;
    this.sessionTitle = "";
    this.totalStats = {
      promptTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      requests: 0,
      toolCalls: 0,
      parallelBatchesSaved: 0,
      savedTokensEstimate: 0
    };
    this.messagesEl.empty();
    this.retryBannerEl.addClass("gts-hidden");
    this.renderEmptyState();
    this.renderStats();
    this.renderChips();
  }

  public showExternalAnswer(question: string, answer: string): void {
    if (this.transcript.length === 0) this.messagesEl.empty();
    this.appendMessageBubble("user", question);
    const modelBody = this.appendMessageBubble("model", "");
    void MarkdownRenderer.render(this.app, answer, modelBody, "", this);
    this.transcript.push(
      { role: "user", text: question, timestamp: new Date().toISOString() },
      { role: "model", text: answer, timestamp: new Date().toISOString() }
    );
  }

  private renderEmptyState(): void {
    const empty = this.messagesEl.createDiv({ cls: "gts-empty" });
    empty.createEl("p", {
      text: "Parallel tool calling & smart context compaction active."
    });
    empty.createEl("p", {
      cls: "gts-empty-sub",
      text: "Reads & writes notes concurrently, uses diff edits, and prunes stale tool outputs automatically."
    });
  }

  private renderStats(): void {
    if (!this.statsEl) return;
    if (!this.getSettings().showTokenUsage) {
      this.statsEl.addClass("gts-hidden");
      return;
    }
    this.statsEl.removeClass("gts-hidden");
    const s = this.totalStats;
    const provider = this.getSettings().provider.toUpperCase();
    this.statsEl.setText(
      `${provider} | Req: ${s.requests} | In: ${s.promptTokens.toLocaleString()} (Cached: ${s.cachedTokens.toLocaleString()}) | Out: ${s.outputTokens.toLocaleString()} | Parallel: ${s.parallelBatchesSaved} | Saved: ~${s.savedTokensEstimate.toLocaleString()}`
    );
  }

  private renderChips(): void {
    if (!this.chipsEl) return;
    this.chipsEl.empty();

    const activeBtn = this.chipsEl.createEl("button", {
      text: this.includeActiveNote ? "Active note: ON" : "Active note: OFF",
      cls: `gts-chip ${this.includeActiveNote ? "is-active" : ""}`
    });
    activeBtn.addEventListener("click", () => {
      this.includeActiveNote = !this.includeActiveNote;
      this.renderChips();
    });

    const settings = this.getSettings();
    const profileBtn = this.chipsEl.createEl("button", {
      text: settings.toolProfile === "vault_only" ? "Tools: Vault" : "Tools: All",
      cls: `gts-chip ${settings.toolProfile === "vault_only" ? "is-active" : ""}`
    });
    profileBtn.addEventListener("click", () => {
      const next = settings.toolProfile === "vault_only" ? "all" : "vault_only";
      void this.onSaveSettings({ toolProfile: next }).then(() => this.renderChips());
    });

    for (const p of this.attachedPaths) {
      const entry = this.app.vault.getAbstractFileByPath(p);
      const label = entry instanceof TFolder ? `📁 ${p.split("/").pop() || p}` : p.split("/").pop() || p;
      const chip = this.chipsEl.createSpan({ cls: "gts-chip is-active" });
      chip.createSpan({ text: label });
      const x = chip.createSpan({ text: " ×", cls: "gts-chip-x" });
      x.addEventListener("click", () => {
        this.attachedPaths.delete(p);
        this.renderChips();
      });
    }
  }

  private handleAutocomplete(): void {
    const val = this.inputEl.value;
    const cursor = this.inputEl.selectionStart ?? val.length;
    const before = val.slice(0, cursor);

    // '/' prompt selector at start of input
    const slashMatch = before.match(/^\/([^\s]*)$/);
    if (slashMatch) {
      const q = slashMatch[1].toLowerCase();
      const matches = this.customPrompts.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 6);
      if (matches.length === 0) {
        this.autocompleteEl.addClass("gts-hidden");
        return;
      }
      this.autocompleteEl.empty();
      this.autocompleteEl.removeClass("gts-hidden");
      for (const p of matches) {
        const item = this.autocompleteEl.createDiv({ cls: "gts-ac-item", text: `/ ${p.name}` });
        item.addEventListener("click", () => {
          this.selectedCustomPrompt = p.content;
          if (this.promptSelect) this.promptSelect.value = p.content;
          this.inputEl.value = "";
          this.autocompleteEl.addClass("gts-hidden");
          new Notice(`Active prompt: ${p.name}`);
        });
      }
      return;
    }

    // '@' file or folder mention
    const atMatch = before.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      const q = atMatch[1].toLowerCase();
      const folders = this.app.vault
        .getAllLoadedFiles()
        .filter((f): f is TFolder => f instanceof TFolder && f.path !== "/" && f.path.toLowerCase().includes(q))
        .slice(0, 4);
      const files = this.app.vault
        .getFiles()
        .filter((f) => f.path.toLowerCase().includes(q))
        .slice(0, 6);
      const items = [...folders, ...files].slice(0, 8);

      if (items.length === 0) {
        this.autocompleteEl.addClass("gts-hidden");
        return;
      }
      this.autocompleteEl.empty();
      this.autocompleteEl.removeClass("gts-hidden");
      for (const entry of items) {
        const label = entry instanceof TFolder ? `📁 ${entry.path}/` : entry.path;
        const row = this.autocompleteEl.createDiv({ cls: "gts-ac-item", text: label });
        row.addEventListener("click", () => {
          this.attachedPaths.add(entry.path);
          this.renderChips();
          const replaced = before.replace(/@([^\s]*)$/, "") + val.slice(cursor);
          this.inputEl.value = replaced;
          this.autocompleteEl.addClass("gts-hidden");
          this.inputEl.focus();
        });
      }
      return;
    }

    this.autocompleteEl.addClass("gts-hidden");
  }

  private appendMessageBubble(role: "user" | "model", text: string): HTMLElement {
    const wrapper = this.messagesEl.createDiv({ cls: `gts-msg gts-msg-${role}` });
    const body = wrapper.createDiv({ cls: "gts-msg-body" });
    if (text) body.setText(text);
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    return body;
  }

  private async handleSend(): Promise<void> {
    const text = this.inputEl.value.trim();
    if (!text || this.abortController) return;

    if (this.transcript.length === 0) {
      this.messagesEl.empty();
      this.sessionTitle = text.slice(0, 50);
    }

    this.inputEl.value = "";
    this.appendMessageBubble("user", text);

    const attached = Array.from(this.attachedPaths);
    if (this.includeActiveNote) {
      const active = this.app.workspace.getActiveFile();
      if (active instanceof TFile && !attached.includes(active.path)) {
        attached.unshift(active.path);
      }
    }

    const modelWrap = this.messagesEl.createDiv({ cls: "gts-msg gts-msg-model" });
    const thoughtsDetails = modelWrap.createEl("details", { cls: "gts-thoughts gts-hidden" });
    thoughtsDetails.createEl("summary", { text: "Reasoning" });
    const thoughtsPre = thoughtsDetails.createDiv({ cls: "gts-thoughts-body" });

    const toolsDetails = modelWrap.createEl("details", { cls: "gts-tools gts-hidden" });
    const toolsSummary = toolsDetails.createEl("summary", { text: "Tools (0)" });
    const toolsList = toolsDetails.createDiv({ cls: "gts-tools-list" });

    const answerBody = modelWrap.createDiv({ cls: "gts-msg-body" });
    answerBody.setText("...");

    this.abortController = new AbortController();
    this.sendBtn.disabled = true;
    this.stopBtn.removeClass("gts-hidden");
    this.retryBannerEl.addClass("gts-hidden");

    let streamedText = "";
    let streamedThoughts = "";
    const turnToolResults: ToolExecutionResult[] = [];
    const pendingRows = new Map<string, HTMLElement>();
    const baseStats = { ...this.totalStats };

    try {
      const result = await this.runner.runTurn({
        userMessage: text,
        history: this.history,
        attachedFiles: attached,
        customInstructions: this.selectedCustomPrompt || undefined,
        signal: this.abortController.signal,
        confirmWrites: (calls) =>
          new Promise<boolean>((resolve) => {
            new BatchWriteConfirmModal(this.app, calls, resolve).open();
          }),
        callbacks: {
          onRetryWait: (info) => {
            this.retryBannerEl.removeClass("gts-hidden");
            this.retryBannerEl.setText(
              `⏳ ${info.reason} — retrying in ${info.remainingSeconds}s... (${info.attempt}/${info.maxRetries})`
            );
          },
          onRetryResume: () => {
            this.retryBannerEl.addClass("gts-hidden");
          },
          onThoughtDelta: (d) => {
            thoughtsDetails.removeClass("gts-hidden");
            streamedThoughts += d;
            thoughtsPre.setText(streamedThoughts);
          },
          onTextDelta: (d) => {
            streamedText += d;
            answerBody.setText(streamedText);
            this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
          },
          onToolBatchStart: (calls: ToolCallItem[]) => {
            toolsDetails.removeClass("gts-hidden");
            const badge = calls.length > 1 ? `⚡ ${calls.length} parallel` : "1 call";
            toolsSummary.setText(`Tools (${turnToolResults.length + calls.length} • ${badge})`);
          },
          onToolStart: (call: ToolCallItem) => {
            const key = call.id || `${call.name}_${pendingRows.size}`;
            const row = toolsList.createDiv({ cls: "gts-tool-row" });
            row.setText(`⏳ ${call.name}...`);
            pendingRows.set(key, row);
            this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
          },
          onToolResult: (res: ToolExecutionResult) => {
            turnToolResults.push(res);
            const key = res.id || Array.from(pendingRows.keys()).find((k) => k.startsWith(res.toolName));
            const row = key ? pendingRows.get(key) : undefined;
            const label = `${res.success ? "✓" : "✗"} ${res.toolName} (${res.durationMs}ms)${res.error ? ` — ${res.error}` : ""}`;
            if (row) {
              row.setText(label);
              if (key) pendingRows.delete(key);
            } else {
              toolsList.createDiv({ cls: "gts-tool-row" }).setText(label);
            }
            this.updateUndoButton();
            this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
          },
          onUsageUpdate: (s) => {
            this.totalStats = {
              promptTokens: baseStats.promptTokens + s.promptTokens,
              cachedTokens: baseStats.cachedTokens + s.cachedTokens,
              outputTokens: baseStats.outputTokens + s.outputTokens,
              requests: baseStats.requests + s.requests,
              toolCalls: baseStats.toolCalls + s.toolCalls,
              parallelBatchesSaved: baseStats.parallelBatchesSaved + s.parallelBatchesSaved,
              savedTokensEstimate: baseStats.savedTokensEstimate + s.savedTokensEstimate
            };
            this.renderStats();
          }
        }
      });

      this.history = result.history;
      const finalMarkdown = result.finalText || streamedText || "(No response)";
      answerBody.empty();
      await MarkdownRenderer.render(this.app, finalMarkdown, answerBody, "", this);

      this.transcript.push(
        { role: "user", text, timestamp: new Date().toISOString() },
        {
          role: "model",
          text: finalMarkdown,
          thoughts: result.thoughts || undefined,
          tools: turnToolResults,
          timestamp: new Date().toISOString()
        }
      );

      await this.sessionService.saveSession(
        this.sessionId,
        this.sessionTitle,
        this.transcript,
        this.totalStats
      );
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        answerBody.setText(streamedText ? `${streamedText}\n\n[Stopped]` : "[Stopped]");
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        answerBody.setText(`Error: ${msg}`);
        new Notice(`Gemini Turbo error: ${msg}`);
      }
    } finally {
      this.abortController = null;
      this.sendBtn.disabled = false;
      this.stopBtn.addClass("gts-hidden");
      this.retryBannerEl.addClass("gts-hidden");
      this.updateUndoButton();
      this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
    }
  }
}
