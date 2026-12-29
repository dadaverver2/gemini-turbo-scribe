import { Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { AgentRunner } from "./services/agentRunner";
import { AgentsMdGenerator } from "./services/agentsMdGenerator";
import { BatchUndoManager } from "./services/batchUndo";
import { EditorActionService } from "./services/editorActions";
import { GeminiClient } from "./services/geminiClient";
import { createInlineCompletionExtension } from "./services/inlineCompletion";
import { MultiProviderClient } from "./services/llmProvider";
import { SchedulerService } from "./services/schedulerService";
import { SessionService } from "./services/sessionService";
import { ToolEngine } from "./tools/toolEngine";
import { registerVaultTools } from "./tools/vaultTools";
import { registerWebAndMediaTools } from "./tools/webTools";
import { DEFAULT_SETTINGS, GeminiTurboSettings, ProviderType } from "./types";
import { TurboAgentView, VIEW_TYPE_TURBO_AGENT } from "./ui/agentView";
import { AudioSuggestModal, GenerateImageModal } from "./ui/modals";
import { SchedulerModal } from "./ui/schedulerModal";
import { GeminiTurboSettingTab } from "./ui/settingsTab";

const SECRET_KEY_ID = "gemini-turbo-scribe-api-key";

export default class GeminiTurboPlugin extends Plugin {
  declare settings: GeminiTurboSettings;
  private cachedApiKey = "";
  geminiClient!: GeminiClient;
  llm!: MultiProviderClient;
  toolEngine!: ToolEngine;
  batchUndo!: BatchUndoManager;
  runner!: AgentRunner;
  sessionService!: SessionService;
  editorActions!: EditorActionService;
  scheduler!: SchedulerService;
  agentsMdGenerator!: AgentsMdGenerator;

  getProviderKey(provider: ProviderType): string {
    const secretStorage = (
      this.app as { secretStorage?: { getSecret(id: string): string | null } }
    ).secretStorage;
    if (provider === "gemini") {
      const secretName = this.settings.apiKeySecretName || SECRET_KEY_ID;
      const fromStorage = secretStorage?.getSecret(secretName);
      return (fromStorage || this.cachedApiKey || this.settings.apiKey || "").trim();
    }
    if (provider === "openai") {
      const secretName = this.settings.openaiApiKeySecretName || "gemini-turbo-scribe-openai-key";
      return (secretStorage?.getSecret(secretName) || "").trim();
    }
    if (provider === "anthropic") {
      const secretName = this.settings.anthropicApiKeySecretName || "gemini-turbo-scribe-anthropic-key";
      return (secretStorage?.getSecret(secretName) || "").trim();
    }
    return "";
  }

  hasActiveCredentials(): boolean {
    if (this.settings.provider === "ollama") return true;
    return Boolean(this.getProviderKey(this.settings.provider));
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    this.geminiClient = new GeminiClient(() => this.getProviderKey("gemini"));
    this.llm = new MultiProviderClient(
      this.geminiClient,
      () => this.settings,
      (p) => this.getProviderKey(p)
    );
    this.toolEngine = new ToolEngine();
    this.batchUndo = new BatchUndoManager();

    registerVaultTools(
      this.toolEngine,
      this.app,
      () => this.settings.historyFolder,
      async (prompt, contextText) => {
        const res = await this.llm.generateContent({
          model: this.settings.models.fast,
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: contextText
                    ? `${prompt}\n\n[Note Content]\n${contextText}`
                    : prompt
                }
              ]
            }
          ],
          temperature: 0.2,
          maxOutputTokens: 800
        });
        return res.text.trim();
      }
    );
    registerWebAndMediaTools(this.toolEngine, this.app, this.geminiClient, () => ({
      fast: this.settings.models.fast,
      image: this.settings.models.image
    }));

    this.runner = new AgentRunner(
      this.app,
      this.llm,
      this.geminiClient,
      this.toolEngine,
      this.batchUndo,
      () => this.settings
    );
    this.sessionService = new SessionService(this.app, () => this.settings);
    this.editorActions = new EditorActionService(this.app, this.llm, () => this.settings);
    this.agentsMdGenerator = new AgentsMdGenerator(
      this.app,
      this.llm,
      this.geminiClient,
      () => this.settings
    );
    this.scheduler = new SchedulerService(
      this.app,
      this.runner,
      () => this.settings,
      () => this.saveSettings(),
      () => this.hasActiveCredentials()
    );

    this.registerEditorExtension(
      createInlineCompletionExtension(
        this.editorActions,
        () => this.settings,
        () => this.hasActiveCredentials()
      )
    );

    const startupTimer = window.setTimeout(() => {
      void this.scheduler.checkDueTasks();
    }, 15_000);
    this.register(() => window.clearTimeout(startupTimer));
    this.registerInterval(
      window.setInterval(() => {
        void this.scheduler.checkDueTasks();
      }, 60_000)
    );

    this.registerView(
      VIEW_TYPE_TURBO_AGENT,
      (leaf: WorkspaceLeaf) =>
        new TurboAgentView(
          leaf,
          this.runner,
          this.sessionService,
          this.batchUndo,
          () => this.settings,
          async (patch) => {
            this.settings = { ...this.settings, ...patch };
            await this.saveSettings();
          }
        )
    );

    this.addRibbonIcon("zap", "Open Gemini Turbo", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-turbo-agent",
      name: "Open Gemini Turbo Agent",
      callback: () => void this.activateView()
    });

    this.addCommand({
      id: "new-turbo-session",
      name: "New Agent Session",
      callback: async () => {
        const view = await this.activateView();
        view?.resetSession();
      }
    });

    this.addCommand({
      id: "summarize-active-file",
      name: "Summarize Active File to Frontmatter",
      callback: () => void this.editorActions.summarizeActiveFile()
    });

    this.addCommand({
      id: "rewrite-selection",
      name: "Rewrite Selection",
      editorCallback: (editor) => void this.editorActions.rewriteSelection(editor)
    });

    this.addCommand({
      id: "explain-selection",
      name: "Explain Selection in Agent View",
      editorCallback: async (editor) => {
        const view = await this.activateView();
        await this.editorActions.explainSelection(editor, (q, a) => {
          view?.showExternalAnswer(q, a);
        });
      }
    });

    this.addCommand({
      id: "complete-at-cursor",
      name: "Complete at Cursor",
      editorCallback: async (editor) => {
        const cursor = editor.getCursor();
        const doc = editor.getValue();
        const offset = editor.posToOffset(cursor);
        const prefix = doc.slice(0, offset);
        const suffix = doc.slice(offset);
        new Notice("Generating completion...");
        const completion = await this.editorActions.generateInlineCompletion(prefix, suffix);
        if (completion) {
          editor.replaceRange(completion, cursor);
        }
      }
    });

    this.addCommand({
      id: "generate-image",
      name: "Generate Image",
      callback: () => {
        new GenerateImageModal(this.app, this.geminiClient, () => this.settings.models.image).open();
      }
    });

    this.addCommand({
      id: "toggle-completions",
      name: "Toggle Inline Completions",
      callback: async () => {
        this.settings.completionsEnabled = !this.settings.completionsEnabled;
        await this.saveSettings();
        new Notice(
          `Inline completions ${this.settings.completionsEnabled ? "enabled" : "disabled"}.`
        );
      }
    });

    this.addCommand({
      id: "manage-scheduled-tasks",
      name: "Manage Scheduled Tasks",
      callback: () => {
        new SchedulerModal(
          this.app,
          this.scheduler,
          () => this.settings,
          () => this.saveSettings()
        ).open();
      }
    });

    this.addCommand({
      id: "generate-agents-md",
      name: "Generate / Update AGENTS.md",
      callback: () => {
        void this.agentsMdGenerator.generate({ useGoogleFiles: true }).catch((e) => {
          new Notice(`Failed to generate AGENTS.md: ${e instanceof Error ? e.message : String(e)}`);
        });
      }
    });

    this.addCommand({
      id: "transcribe-audio",
      name: "Transcribe Audio Recording",
      callback: () => {
        new AudioSuggestModal(this.app, (file) => {
          void this.editorActions.transcribeAudioFile(file).catch((e) => {
            new Notice(`Transcription failed: ${e instanceof Error ? e.message : String(e)}`);
          });
        }).open();
      }
    });

    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, editor) => {
        if (!editor.getSelection().trim()) return;
        menu.addItem((item) =>
          item
            .setTitle("Gemini Turbo: Rewrite Selection")
            .setIcon("zap")
            .onClick(() => void this.editorActions.rewriteSelection(editor))
        );
        menu.addItem((item) =>
          item
            .setTitle("Gemini Turbo: Explain Selection")
            .setIcon("help-circle")
            .onClick(() => {
              void (async () => {
                const view = await this.activateView();
                await this.editorActions.explainSelection(editor, (q, a) => {
                  view?.showExternalAnswer(q, a);
                });
              })();
            })
        );
      })
    );

    this.addSettingTab(new GeminiTurboSettingTab(this.app, this));
  }

  async activateView(): Promise<TurboAgentView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_TURBO_AGENT)[0];
    if (!leaf) {
      const targetLeaf =
        this.settings.chatLocation === "tab"
          ? workspace.getLeaf("tab")
          : workspace.getRightLeaf(false);
      if (targetLeaf) {
        await targetLeaf.setViewState({ type: VIEW_TYPE_TURBO_AGENT, active: true });
        leaf = targetLeaf;
      }
    }
    if (leaf) {
      void workspace.revealLeaf(leaf);
      return leaf.view as TurboAgentView;
    }
    return null;
  }

  refreshViewModels(): void {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TURBO_AGENT)) {
      const view = leaf.view;
      if (view instanceof TurboAgentView) {
        view.populateModels();
      }
    }
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<GeminiTurboSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
    if (data?.models) {
      this.settings.models = { ...DEFAULT_SETTINGS.models, ...data.models };
    }

    const secretName = this.settings.apiKeySecretName || SECRET_KEY_ID;
    const secretStorage = (
      this.app as { secretStorage?: { getSecret(id: string): string | null; setSecret(id: string, val: string): void } }
    ).secretStorage;
    if (secretStorage) {
      const stored = secretStorage.getSecret(secretName);
      if (stored) {
        this.cachedApiKey = stored;
      } else if (this.settings.apiKey) {
        this.cachedApiKey = this.settings.apiKey;
        this.settings.apiKeySecretName = secretName;
        secretStorage.setSecret(secretName, this.settings.apiKey);
        this.settings.apiKey = "";
        await this.saveSettings();
      }
    } else {
      this.cachedApiKey = this.settings.apiKey || "";
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
