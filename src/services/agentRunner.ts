import { App, TFile, normalizePath } from "obsidian";
import { GeminiContent, GeminiPart, GeminiTurboSettings, ToolCallItem, ToolExecutionResult, UsageStats } from "../types";
import { ToolEngine, WriteConfirmationHandler } from "../tools/toolEngine";
import { GeminiClient } from "./geminiClient";
import { buildCompactSystemPrompt, compactHistory } from "./contextCompactor";

export interface AgentRunCallbacks {
  onTextDelta?: (delta: string) => void;
  onThoughtDelta?: (delta: string) => void;
  onToolBatchStart?: (calls: ToolCallItem[]) => void;
  onToolResult?: (result: ToolExecutionResult) => void;
  onUsageUpdate?: (stats: UsageStats) => void;
}

export interface AgentRunResult {
  finalText: string;
  thoughts: string;
  history: GeminiContent[];
  stats: UsageStats;
  iterations: number;
}

export class AgentRunner {
  constructor(
    private app: App,
    private client: GeminiClient,
    private toolEngine: ToolEngine,
    private getSettings: () => GeminiTurboSettings
  ) {}

  async loadAgentsMd(): Promise<string | undefined> {
    const settings = this.getSettings();
    if (!settings.includeAgentsMd) return undefined;

    const candidates = [
      "AGENTS.md",
      normalizePath(`${settings.historyFolder}/AGENTS.md`),
      "gemini-scribe/AGENTS.md"
    ];
    for (const p of candidates) {
      const f = this.app.vault.getAbstractFileByPath(p);
      if (f instanceof TFile) {
        return await this.app.vault.cachedRead(f);
      }
    }
    return undefined;
  }

  async runTurn(params: {
    userMessage: string;
    history: GeminiContent[];
    attachedFiles?: string[];
    customInstructions?: string;
    modelOverride?: string;
    signal?: AbortSignal;
    confirmWrites?: WriteConfirmationHandler;
    callbacks?: AgentRunCallbacks;
  }): Promise<AgentRunResult> {
    const settings = this.getSettings();
    const model = params.modelOverride || settings.models.chat;
    const agentsMd = await this.loadAgentsMd();
    const systemInstruction = buildCompactSystemPrompt({
      userName: settings.userName,
      agentsMd,
      agentsMdMaxChars: settings.agentsMdMaxChars,
      customInstructions: params.customInstructions
    });

    // Build user prompt with optional lightweight @attached file contents
    let fullUserText = params.userMessage;
    if (params.attachedFiles && params.attachedFiles.length > 0) {
      const snippets: string[] = [];
      for (const p of params.attachedFiles.slice(0, 6)) {
        const f = this.app.vault.getAbstractFileByPath(normalizePath(p));
        if (f instanceof TFile) {
          const raw = await this.app.vault.cachedRead(f);
          const capped = raw.length > 6000 ? raw.slice(0, 6000) + "\n...[truncated]" : raw;
          snippets.push(`--- ${f.path} ---\n${capped}`);
        }
      }
      if (snippets.length > 0) {
        fullUserText = `${fullUserText}\n\n[Attached Context]\n${snippets.join("\n\n")}`;
      }
    }

    const workingHistory: GeminiContent[] = [
      ...params.history,
      { role: "user", parts: [{ text: fullUserText }] }
    ];

    const stats: UsageStats = {
      promptTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      requests: 0,
      toolCalls: 0,
      parallelBatchesSaved: 0
    };

    const declarations = this.toolEngine.getDeclarations();
    let iterations = 0;
    let finalText = "";
    let allThoughts = "";

    while (iterations < settings.maxAgentIterations) {
      if (params.signal?.aborted) break;
      iterations++;

      const { compacted } = compactHistory(workingHistory, {
        maxHistoryTokens: settings.maxHistoryTokens,
        staleToolAge: settings.staleToolAge,
        maxToolOutputChars: settings.maxToolOutputChars
      });

      const response = await this.client.streamGenerateContent(
        {
          model,
          contents: compacted,
          systemInstruction,
          tools: declarations,
          signal: params.signal
        },
        {
          onText: params.callbacks?.onTextDelta,
          onThought: params.callbacks?.onThoughtDelta
        }
      );

      stats.requests += 1;
      stats.promptTokens += response.usage.promptTokenCount;
      stats.cachedTokens += response.usage.cachedContentTokenCount;
      stats.outputTokens += response.usage.candidatesTokenCount;
      params.callbacks?.onUsageUpdate?.({ ...stats });

      if (response.thoughts) {
        allThoughts += (allThoughts ? "\n" : "") + response.thoughts;
      }

      // Build model turn parts preserving functionCall & thoughtSignature
      const modelParts: GeminiPart[] =
        response.rawParts.length > 0
          ? response.rawParts
          : response.text
            ? [{ text: response.text }]
            : [];

      if (modelParts.length > 0) {
        workingHistory.push({ role: "model", parts: modelParts });
      }

      if (response.toolCalls.length === 0) {
        finalText = response.text;
        break;
      }

      // Parallel tool execution!
      stats.toolCalls += response.toolCalls.length;
      if (response.toolCalls.length > 1) {
        stats.parallelBatchesSaved += response.toolCalls.length - 1;
      }
      params.callbacks?.onToolBatchStart?.(response.toolCalls);

      const results = await this.toolEngine.executeBatch(response.toolCalls, {
        concurrency: settings.parallelConcurrency,
        confirmWrites: settings.toolPolicy === "confirm_writes" ? params.confirmWrites : undefined,
        onToolFinish: (res) => params.callbacks?.onToolResult?.(res)
      });

      params.callbacks?.onUsageUpdate?.({ ...stats });

      const responseParts: GeminiPart[] = results.map((r) => ({
        functionResponse: {
          ...(r.id ? { id: r.id } : {}),
          name: r.toolName,
          response: r.success ? { result: r.data } : { error: r.error ?? "Tool failed" }
        }
      }));

      workingHistory.push({ role: "user", parts: responseParts });
    }

    return {
      finalText,
      thoughts: allThoughts,
      history: workingHistory,
      stats,
      iterations
    };
  }
}
