export type ToolPolicyMode = "yolo" | "confirm_writes";
export type ToolProfileMode = "all" | "vault_only";
export type ProviderType = "gemini" | "openai" | "ollama" | "anthropic";
export type ChatLocationMode = "sidebar" | "tab";

export interface ModelRoles {
  chat: string;
  fast: string;
  completions: string;
  image: string;
}

export interface ScheduledTaskConfig {
  id: string;
  name: string;
  prompt: string;
  intervalMinutes: number;
  enabled: boolean;
  model?: string;
  lastRunAt?: number;
  nextRunAt?: number;
  consecutiveFailures?: number;
  lastStatus?: "ok" | "error";
  lastError?: string;
}

export interface GeminiTurboSettings {
  /** Legacy plain-text field kept only for one-time migration into Obsidian SecretStorage. */
  apiKey: string;
  /** Secret name in Obsidian Keychain for Gemini. */
  apiKeySecretName: string;
  /** Secret name in Obsidian Keychain for OpenAI / OpenRouter / Groq. */
  openaiApiKeySecretName: string;
  /** Secret name in Obsidian Keychain for Anthropic. */
  anthropicApiKeySecretName: string;
  provider: ProviderType;
  openaiBaseUrl: string;
  ollamaBaseUrl: string;
  chatLocation: ChatLocationMode;
  models: ModelRoles;
  userName: string;
  historyFolder: string;
  saveSessions: boolean;
  includeAgentsMd: boolean;
  agentsMdMaxChars: number;
  maxHistoryTokens: number;
  staleToolAge: number;
  maxToolOutputChars: number;
  maxAgentIterations: number;
  parallelConcurrency: number;
  retryCooldownSeconds: number;
  toolPolicy: ToolPolicyMode;
  toolProfile: ToolProfileMode;
  enableExplicitCaching: boolean;
  explicitCacheMinTokens: number;
  completionsEnabled: boolean;
  completionsDelayMs: number;
  showTokenUsage: boolean;
  summaryFrontmatterKey: string;
  scheduledTasks: ScheduledTaskConfig[];
  cachedModels: Array<{ id: string; label: string; supportsImage?: boolean }>;
}

export const DEFAULT_SETTINGS: GeminiTurboSettings = {
  apiKey: "",
  apiKeySecretName: "gemini-turbo-scribe-api-key",
  openaiApiKeySecretName: "gemini-turbo-scribe-openai-key",
  anthropicApiKeySecretName: "gemini-turbo-scribe-anthropic-key",
  provider: "gemini",
  openaiBaseUrl: "https://api.openai.com/v1",
  ollamaBaseUrl: "http://localhost:11434",
  chatLocation: "sidebar",
  models: {
    chat: "gemini-2.5-flash",
    fast: "gemini-2.5-flash-lite",
    completions: "gemini-2.5-flash-lite",
    image: "gemini-2.5-flash-image"
  },
  userName: "User",
  historyFolder: "gemini-turbo-scribe",
  saveSessions: true,
  includeAgentsMd: true,
  agentsMdMaxChars: 2500,
  maxHistoryTokens: 28000,
  staleToolAge: 3,
  maxToolOutputChars: 10000,
  maxAgentIterations: 15,
  parallelConcurrency: 8,
  retryCooldownSeconds: 40,
  toolPolicy: "yolo",
  toolProfile: "all",
  enableExplicitCaching: false,
  explicitCacheMinTokens: 32768,
  completionsEnabled: false,
  completionsDelayMs: 650,
  showTokenUsage: true,
  summaryFrontmatterKey: "summary",
  scheduledTasks: [],
  cachedModels: [
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    { id: "gemini-2.5-flash-lite", label: "Gemini 2.5 Flash-Lite" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-3-flash-preview", label: "Gemini 3 Flash Preview" },
    { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview" },
    { id: "gemini-2.5-flash-image", label: "Nano Banana (Image)", supportsImage: true }
  ]
};

export interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType: string; fileUri: string };
  functionCall?: {
    id?: string;
    name: string;
    args: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface FunctionDeclaration {
  name: string;
  description: string;
  parameters: {
    type: "OBJECT";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface ToolCallItem {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  thoughtSignature?: string;
}

export interface ToolExecutionResult {
  toolName: string;
  args: Record<string, unknown>;
  id?: string;
  success: boolean;
  data?: unknown;
  error?: string;
  durationMs: number;
}

export interface UsageStats {
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  requests: number;
  toolCalls: number;
  parallelBatchesSaved: number;
  savedTokensEstimate: number;
}

export interface StreamCallbacks {
  onText?: (delta: string) => void;
  onThought?: (delta: string) => void;
}
