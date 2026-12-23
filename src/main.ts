import { Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { AgentRunner } from "./services/agentRunner";
import { EditorActionService } from "./services/editorActions";
import { GeminiClient } from "./services/geminiClient";
import { SessionService } from "./services/sessionService";
import { ToolEngine } from "./tools/toolEngine";
import { registerVaultTools } from "./tools/vaultTools";
import { registerWebAndMediaTools } from "./tools/webTools";
import { DEFAULT_SETTINGS, GeminiTurboSettings } from "./types";
import { TurboAgentView, VIEW_TYPE_TURBO_AGENT } from "./ui/agentView";
import { GenerateImageModal } from "./ui/modals";
import { GeminiTurboSettingTab } from "./ui/settingsTab";

export default class GeminiTurboPlugin extends Plugin {
  declare settings: GeminiTurboSettings;
  client!: GeminiClient;
  toolEngine!: ToolEngine;
  runner!: AgentRunner;
  sessionService!: SessionService;
  editorActions!: EditorActionService;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.client = new GeminiClient(() => this.settings.apiKey);
    this.toolEngine = new ToolEngine();

    registerVaultTools(this.toolEngine, this.app, () => this.settings.historyFolder);
    registerWebAndMediaTools(this.toolEngine, this.app, this.client, () => ({
      fast: this.settings.models.fast,
      image: this.settings.models.image
    }));

    this.runner = new AgentRunner(this.app, this.client, this.toolEngine, () => this.settings);
    this.sessionService = new SessionService(this.app, () => this.settings);
    this.editorActions = new EditorActionService(this.app, this.client, () => this.settings);

    this.registerView(
      VIEW_TYPE_TURBO_AGENT,
      (leaf: WorkspaceLeaf) =>
        new TurboAgentView(
          leaf,
          this.runner,
          this.sessionService,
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
        new GenerateImageModal(this.app, this.client, () => this.settings.models.image).open();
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

    this.addSettingTab(new GeminiTurboSettingTab(this.app, this));
  }

  async activateView(): Promise<TurboAgentView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_TURBO_AGENT)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: VIEW_TYPE_TURBO_AGENT, active: true });
        leaf = rightLeaf;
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
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
