import { App, Notice, PluginSettingTab, Setting, SettingDefinitionItem } from "obsidian";
import GeminiTurboPlugin from "../main";
import { ToolPolicyMode, ToolProfileMode } from "../types";
import { SchedulerModal } from "./schedulerModal";

export class GeminiTurboSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: GeminiTurboPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: "Tool Profile",
        control: {
          type: "dropdown",
          key: "toolProfile",
          options: { all: "All Tools", vault_only: "Vault Only (Minimal Tokens)" }
        }
      },
      {
        name: "Explicit Context Caching",
        control: { type: "toggle", key: "enableExplicitCaching" }
      },
      {
        name: "Include AGENTS.md",
        control: { type: "toggle", key: "includeAgentsMd" }
      },
      {
        name: "Inline Ghost Completions",
        control: { type: "toggle", key: "completionsEnabled" }
      },
      {
        name: "Save Agent Sessions as Markdown",
        control: { type: "toggle", key: "saveSessions" }
      },
      {
        name: "Show Token & Parallel Savings HUD",
        control: { type: "toggle", key: "showTokenUsage" }
      }
    ];
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName("Connection").setHeading();

    new Setting(containerEl)
      .setName("Gemini API Key")
      .setDesc("Stored securely in Obsidian SecretStorage (never written in plain text to data.json).")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("AIza...")
          .setValue(this.plugin.getApiKey())
          .onChange(async (val) => {
            await this.plugin.setApiKey(val.trim());
          });
      })
      .addButton((btn) =>
        btn.setButtonText("Refresh Models").onClick(async () => {
          try {
            btn.setDisabled(true);
            const models = await this.plugin.client.listModels();
            if (models.length > 0) {
              this.plugin.settings.cachedModels = models;
              await this.plugin.saveSettings();
              this.plugin.refreshViewModels();
              new Notice(`Loaded ${models.length} Gemini models.`);
            }
          } catch (e) {
            new Notice(`Failed to load models: ${e instanceof Error ? e.message : String(e)}`);
          } finally {
            btn.setDisabled(false);
          }
        })
      );

    new Setting(containerEl).setName("Models per Role").setHeading();

    const modelOptions = (includeImage: boolean) => {
      const map: Record<string, string> = {};
      for (const m of this.plugin.settings.cachedModels) {
        if (includeImage || !m.supportsImage) map[m.id] = m.label;
      }
      return map;
    };

    new Setting(containerEl)
      .setName("Chat / Agent Model")
      .addDropdown((dd) =>
        dd
          .addOptions(modelOptions(false))
          .setValue(this.plugin.settings.models.chat)
          .onChange(async (v) => {
            this.plugin.settings.models.chat = v;
            await this.plugin.saveSettings();
            this.plugin.refreshViewModels();
          })
      );

    new Setting(containerEl)
      .setName("Fast Model (Summary, Rewrite, Web Search)")
      .addDropdown((dd) =>
        dd
          .addOptions(modelOptions(false))
          .setValue(this.plugin.settings.models.fast)
          .onChange(async (v) => {
            this.plugin.settings.models.fast = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Completions Model")
      .addDropdown((dd) =>
        dd
          .addOptions(modelOptions(false))
          .setValue(this.plugin.settings.models.completions)
          .onChange(async (v) => {
            this.plugin.settings.models.completions = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Image Generation Model")
      .addDropdown((dd) =>
        dd
          .addOptions(modelOptions(true))
          .setValue(this.plugin.settings.models.image)
          .onChange(async (v) => {
            this.plugin.settings.models.image = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Token & Request Efficiency").setHeading();

    new Setting(containerEl)
      .setName("Tool Profile")
      .setDesc("Vault Only omits web_search, fetch_url, and generate_image schemas to save tokens.")
      .addDropdown((dd) =>
        dd
          .addOptions({ all: "All Tools", vault_only: "Vault Only (Minimal Tokens)" })
          .setValue(this.plugin.settings.toolProfile)
          .onChange(async (v) => {
            this.plugin.settings.toolProfile = v as ToolProfileMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Explicit Context Caching")
      .setDesc("Caches >32k token prefixes via Gemini cachedContents API. Keep OFF if using a free-tier API key.")
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.enableExplicitCaching).onChange(async (v) => {
          this.plugin.settings.enableExplicitCaching = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Max History Tokens (Compaction Threshold)")
      .setDesc("Slides/compacts older turns above this estimate (default 28000).")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.maxHistoryTokens)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!isNaN(n) && n >= 4000) {
            this.plugin.settings.maxHistoryTokens = n;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("Stale Tool Output Age (turns)")
      .setDesc("Compress large tool outputs older than N turns into 1-line summaries.")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.staleToolAge)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!isNaN(n) && n >= 1) {
            this.plugin.settings.staleToolAge = n;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("Parallel Tool Concurrency")
      .setDesc("Maximum simultaneous tool executions per batch (default 8).")
      .addText((t) =>
        t.setValue(String(this.plugin.settings.parallelConcurrency)).onChange(async (v) => {
          const n = parseInt(v, 10);
          if (!isNaN(n) && n >= 1 && n <= 20) {
            this.plugin.settings.parallelConcurrency = n;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("Include AGENTS.md")
      .setDesc("Inject AGENTS.md (capped for token efficiency) into the system prompt.")
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.includeAgentsMd).onChange(async (v) => {
          this.plugin.settings.includeAgentsMd = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Generate Vault Context (AGENTS.md)")
      .setDesc("Analyze vault structure & recent notes (with Google Files API) to build AGENTS.md.")
      .addButton((btn) =>
        btn.setButtonText("Generate AGENTS.md").onClick(() => {
          btn.setDisabled(true);
          void this.plugin.agentsMdGenerator
            .generate({ useGoogleFiles: true })
            .catch((e) => new Notice(`Failed: ${e instanceof Error ? e.message : String(e)}`))
            .finally(() => btn.setDisabled(false));
        })
      );

    new Setting(containerEl)
      .setName("Tool Write Policy")
      .setDesc("YOLO executes writes immediately; Confirm asks once per parallel batch.")
      .addDropdown((dd) =>
        dd
          .addOptions({ yolo: "YOLO (Auto-approve)", confirm_writes: "Confirm Writes (Batch)" })
          .setValue(this.plugin.settings.toolPolicy)
          .onChange(async (v) => {
            this.plugin.settings.toolPolicy = v as ToolPolicyMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName("Features & Vault").setHeading();

    new Setting(containerEl)
      .setName("User Name")
      .addText((t) =>
        t.setValue(this.plugin.settings.userName).onChange(async (v) => {
          this.plugin.settings.userName = v || "User";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Session History Folder")
      .addText((t) =>
        t.setValue(this.plugin.settings.historyFolder).onChange(async (v) => {
          this.plugin.settings.historyFolder = v.trim() || "gemini-turbo-scribe";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Save Agent Sessions as Markdown")
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.saveSessions).onChange(async (v) => {
          this.plugin.settings.saveSessions = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Show Token & Parallel Savings HUD")
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.showTokenUsage).onChange(async (v) => {
          this.plugin.settings.showTokenUsage = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Inline Ghost Completions")
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.completionsEnabled).onChange(async (v) => {
          this.plugin.settings.completionsEnabled = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Scheduled Tasks")
      .setDesc(`${this.plugin.settings.scheduledTasks.filter((t) => t.enabled).length} active task(s)`)
      .addButton((btn) =>
        btn.setButtonText("Manage Scheduled Tasks").onClick(() => {
          new SchedulerModal(
            this.app,
            this.plugin.scheduler,
            () => this.plugin.settings,
            () => this.plugin.saveSettings()
          ).open();
        })
      );
  }
}
