import { App, Notice, PluginSettingTab, SettingDefinitionItem } from "obsidian";
import GeminiTurboPlugin from "../main";
import { ChatLocationMode, ProviderType, ToolPolicyMode, ToolProfileMode } from "../types";
import { SchedulerModal } from "./schedulerModal";

export class GeminiTurboSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: GeminiTurboPlugin) {
    super(app, plugin);
  }

  private getModelOptions(includeImage: boolean): Record<string, string> {
    const map: Record<string, string> = {};
    for (const m of this.plugin.settings.cachedModels) {
      if (includeImage || !m.supportsImage) map[m.id] = m.label;
    }
    return map;
  }

  getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    switch (key) {
      case "models.chat":
        return s.models.chat;
      case "models.fast":
        return s.models.fast;
      case "models.completions":
        return s.models.completions;
      case "models.image":
        return s.models.image;
      default:
        return (s as unknown as Record<string, unknown>)[key];
    }
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings;
    switch (key) {
      case "provider":
        s.provider = value as ProviderType;
        break;
      case "chatLocation":
        s.chatLocation = value as ChatLocationMode;
        break;
      case "models.chat":
        s.models.chat = String(value);
        this.plugin.refreshViewModels();
        break;
      case "models.fast":
        s.models.fast = String(value);
        break;
      case "models.completions":
        s.models.completions = String(value);
        break;
      case "models.image":
        s.models.image = String(value);
        break;
      case "toolProfile":
        s.toolProfile = value as ToolProfileMode;
        break;
      case "toolPolicy":
        s.toolPolicy = value as ToolPolicyMode;
        break;
      case "maxHistoryTokens": {
        const n = Number(value);
        if (!isNaN(n) && n >= 4000) s.maxHistoryTokens = n;
        break;
      }
      case "staleToolAge": {
        const n = Number(value);
        if (!isNaN(n) && n >= 1) s.staleToolAge = n;
        break;
      }
      case "parallelConcurrency": {
        const n = Number(value);
        if (!isNaN(n) && n >= 1 && n <= 20) s.parallelConcurrency = n;
        break;
      }
      case "retryCooldownSeconds": {
        const n = Number(value);
        if (!isNaN(n) && n >= 5 && n <= 120) s.retryCooldownSeconds = n;
        break;
      }
      default:
        (s as unknown as Record<string, unknown>)[key] = value;
        break;
    }
    await this.plugin.saveSettings();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: "Connection & Providers",
        items: [
          {
            name: "Active AI Provider",
            desc: "Choose between Google Gemini, OpenAI-compatible (OpenAI/OpenRouter/Groq), Ollama (local), or Anthropic.",
            control: {
              type: "dropdown",
              key: "provider",
              options: {
                gemini: "Google Gemini",
                openai: "OpenAI / OpenRouter / Compatible",
                ollama: "Ollama (Local)",
                anthropic: "Anthropic (Claude)"
              }
            }
          },
          {
            name: "Gemini API Key",
            desc: "Select or create your Gemini API key in Obsidian's Keychain (SecretStorage).",
            control: { type: "secret", key: "apiKeySecretName" }
          },
          {
            name: "OpenAI / OpenRouter API Key",
            desc: "Optional Keychain secret for OpenAI, OpenRouter, or Groq.",
            control: { type: "secret", key: "openaiApiKeySecretName" }
          },
          {
            name: "OpenAI-Compatible Base URL",
            desc: "e.g. https://api.openai.com/v1 or https://openrouter.ai/api/v1",
            control: { type: "text", key: "openaiBaseUrl", placeholder: "https://api.openai.com/v1" }
          },
          {
            name: "Anthropic API Key",
            desc: "Optional Keychain secret for Anthropic Claude.",
            control: { type: "secret", key: "anthropicApiKeySecretName" }
          },
          {
            name: "Ollama Base URL",
            desc: "Local Ollama server URL (default http://localhost:11434).",
            control: { type: "text", key: "ollamaBaseUrl", placeholder: "http://localhost:11434" }
          },
          {
            name: "Available Models",
            desc: "Fetch available models for the currently selected provider.",
            action: (el) => {
              const btn = el.createEl("button", { text: "Refresh Models" });
              btn.addEventListener("click", () => {
                btn.disabled = true;
                void this.plugin.llm
                  .listModels()
                  .then(async (models) => {
                    if (models.length > 0) {
                      this.plugin.settings.cachedModels = models;
                      await this.plugin.saveSettings();
                      this.plugin.refreshViewModels();
                      this.update();
                      new Notice(`Loaded ${models.length} models.`);
                    }
                  })
                  .catch((e) => {
                    new Notice(`Failed to load models: ${e instanceof Error ? e.message : String(e)}`);
                  })
                  .finally(() => {
                    btn.disabled = false;
                  });
              });
            }
          }
        ]
      },
      {
        type: "group",
        heading: "Models per Role",
        items: [
          {
            name: "Chat / Agent Model",
            control: {
              type: "dropdown",
              key: "models.chat",
              options: this.getModelOptions(false)
            }
          },
          {
            name: "Fast Model (Subtasks, Summary, Rewrite, Web Search)",
            control: {
              type: "dropdown",
              key: "models.fast",
              options: this.getModelOptions(false)
            }
          },
          {
            name: "Completions Model",
            control: {
              type: "dropdown",
              key: "models.completions",
              options: this.getModelOptions(false)
            }
          },
          {
            name: "Image Generation Model (Gemini)",
            control: {
              type: "dropdown",
              key: "models.image",
              options: this.getModelOptions(true)
            }
          }
        ]
      },
      {
        type: "group",
        heading: "Token & Request Efficiency",
        items: [
          {
            name: "Tool Profile",
            desc: "Vault Only omits web_search, fetch_url, and generate_image schemas to save tokens.",
            control: {
              type: "dropdown",
              key: "toolProfile",
              options: { all: "All Tools", vault_only: "Vault Only (Minimal Tokens)" }
            }
          },
          {
            name: "Explicit Context Caching",
            desc: "Caches >32k token prefixes via Gemini cachedContents API. Keep OFF for free-tier API keys.",
            control: { type: "toggle", key: "enableExplicitCaching" }
          },
          {
            name: "Max History Tokens (Compaction Threshold)",
            desc: "Slides/compacts older turns above this estimate (minimum 4000, default 28000).",
            control: { type: "number", key: "maxHistoryTokens", min: 4000, step: 1000 }
          },
          {
            name: "Stale Tool Output Age (turns)",
            desc: "Compress large tool outputs older than N turns into 1-line summaries.",
            control: { type: "number", key: "staleToolAge", min: 1, max: 20, step: 1 }
          },
          {
            name: "Parallel Tool Concurrency",
            desc: "Maximum simultaneous tool executions per batch (1–20, default 8).",
            control: { type: "number", key: "parallelConcurrency", min: 1, max: 20, step: 1 }
          },
          {
            name: "Retry Cooldown (seconds)",
            desc: "Wait time with a visible notification before retrying after a 429 rate limit (default 40s).",
            control: { type: "number", key: "retryCooldownSeconds", min: 5, max: 120, step: 5 }
          },
          {
            name: "Include AGENTS.md",
            desc: "Inject AGENTS.md (capped for token efficiency) into the system prompt.",
            control: { type: "toggle", key: "includeAgentsMd" }
          },
          {
            name: "Generate Vault Context (AGENTS.md)",
            desc: "Analyze vault structure & recent notes (with Google Files API) to build AGENTS.md.",
            action: (el) => {
              const btn = el.createEl("button", { text: "Generate AGENTS.md" });
              btn.addEventListener("click", () => {
                btn.disabled = true;
                void this.plugin.agentsMdGenerator
                  .generate({ useGoogleFiles: true })
                  .catch((e) => new Notice(`Failed: ${e instanceof Error ? e.message : String(e)}`))
                  .finally(() => {
                    btn.disabled = false;
                  });
              });
            }
          },
          {
            name: "Tool Write Policy",
            desc: "YOLO executes writes immediately; Confirm asks once per parallel batch.",
            control: {
              type: "dropdown",
              key: "toolPolicy",
              options: { yolo: "YOLO (Auto-approve)", confirm_writes: "Confirm Writes (Batch)" }
            }
          }
        ]
      },
      {
        type: "group",
        heading: "Features & Vault",
        items: [
          {
            name: "Chat View Location",
            desc: "Open the Agent Chat in the right sidebar or as a full main editor tab.",
            control: {
              type: "dropdown",
              key: "chatLocation",
              options: { sidebar: "Right Sidebar", tab: "Main Editor Tab" }
            }
          },
          {
            name: "User Name",
            control: { type: "text", key: "userName", placeholder: "User" }
          },
          {
            name: "Session History Folder",
            control: { type: "text", key: "historyFolder", placeholder: "gemini-turbo-scribe" }
          },
          {
            name: "Save Agent Sessions as Markdown",
            control: { type: "toggle", key: "saveSessions" }
          },
          {
            name: "Show Token & Parallel Savings HUD",
            control: { type: "toggle", key: "showTokenUsage" }
          },
          {
            name: "Inline Ghost Completions",
            control: { type: "toggle", key: "completionsEnabled" }
          },
          {
            name: "Scheduled Tasks",
            desc: `${this.plugin.settings.scheduledTasks.filter((t) => t.enabled).length} active task(s)`,
            action: (el) => {
              const btn = el.createEl("button", { text: "Manage Scheduled Tasks" });
              btn.addEventListener("click", () => {
                new SchedulerModal(
                  this.app,
                  this.plugin.scheduler,
                  () => this.plugin.settings,
                  () => this.plugin.saveSettings()
                ).open();
              });
            }
          }
        ]
      }
    ];
  }
}
