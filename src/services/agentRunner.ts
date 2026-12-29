import { App, Notice, TFile, TFolder, normalizePath } from "obsidian";
import { GeminiContent, GeminiPart, GeminiTurboSettings, ToolCallItem, ToolExecutionResult, UsageStats } from "../types";
import { ToolEngine, WriteConfirmationHandler } from "../tools/toolEngine";
import { BatchUndoManager } from "./batchUndo";
import { buildCompactSystemPrompt, compactHistory, estimateContentTokens } from "./contextCompactor";
import { GeminiClient } from "./geminiClient";
import { MultiProviderClient } from "./llmProvider";
import { RetryWaitInfo, withCooldownRetry } from "./retry";

const MULTIMODAL_MIMES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
  mp3: "audio/mp3",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  webm: "audio/webm"
};

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface AgentRunCallbacks {
  onTextDelta?: (delta: string) => void;
  onThoughtDelta?: (delta: string) => void;
  onToolBatchStart?: (calls: ToolCallItem[]) => void;
  onToolStart?: (call: ToolCallItem) => void;
  onToolResult?: (result: ToolExecutionResult) => void;
  onRetryWait?: (info: RetryWaitInfo) => void;
  onRetryResume?: () => void;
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
    private llm: MultiProviderClient,
    private geminiClient: GeminiClient,
    private toolEngine: ToolEngine,
    private batchUndo: BatchUndoManager,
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

    const userParts: GeminiPart[] = [];
    let fullUserText = params.userMessage;

    if (params.attachedFiles && params.attachedFiles.length > 0) {
      const textSnippets: string[] = [];
      const resolvedFiles: TFile[] = [];

      for (const p of params.attachedFiles.slice(0, 8)) {
        const entry = this.app.vault.getAbstractFileByPath(normalizePath(p));
        if (entry instanceof TFile) {
          resolvedFiles.push(entry);
        } else if (entry instanceof TFolder) {
          const folderFiles: TFile[] = [];
          const collectFolder = (dir: TFolder) => {
            for (const ch of dir.children) {
              if (ch instanceof TFile && (ch.extension === "md" || ch.extension === "canvas")) {
                folderFiles.push(ch);
              } else if (ch instanceof TFolder) {
                collectFolder(ch);
              }
            }
          };
          collectFolder(entry);
          folderFiles.sort((a, b) => b.stat.mtime - a.stat.mtime);
          for (const ff of folderFiles.slice(0, 10)) {
            if (!resolvedFiles.includes(ff)) resolvedFiles.push(ff);
          }
        }
      }

      for (const f of resolvedFiles.slice(0, 12)) {
        const mime = MULTIMODAL_MIMES[f.extension.toLowerCase()];
        if (mime) {
          const buf = await this.app.vault.readBinary(f);
          userParts.push({ inlineData: { mimeType: mime, data: arrayBufferToBase64(buf) } });
        } else {
          const raw = await this.app.vault.cachedRead(f);
          const cap = resolvedFiles.length > 4 ? 3000 : 6000;
          const capped = raw.length > cap ? raw.slice(0, cap) + "\n...[truncated]" : raw;
          textSnippets.push(`--- ${f.path} ---\n${capped}`);
        }
      }
      if (textSnippets.length > 0) {
        fullUserText = `${fullUserText}\n\n[Attached Context]\n${textSnippets.join("\n\n")}`;
      }
    }

    userParts.unshift({ text: fullUserText });

    const workingHistory: GeminiContent[] = [
      ...params.history,
      { role: "user", parts: userParts }
    ];

    const stats: UsageStats = {
      promptTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      requests: 0,
      toolCalls: 0,
      parallelBatchesSaved: 0,
      savedTokensEstimate: 0
    };

    const declarations = this.toolEngine.getDeclarations(settings.toolProfile);
    let iterations = 0;
    let finalText = "";
    let allThoughts = "";

    while (iterations < settings.maxAgentIterations) {
      if (params.signal?.aborted) break;
      iterations++;

      const { compacted, savedChars } = compactHistory(workingHistory, {
        maxHistoryTokens: settings.maxHistoryTokens,
        staleToolAge: settings.staleToolAge,
        maxToolOutputChars: settings.maxToolOutputChars
      });
      stats.savedTokensEstimate += Math.ceil(savedChars / 4);

      let cachedContentName: string | undefined;
      let contentsToSend = compacted;
      if (
        settings.provider === "gemini" &&
        settings.enableExplicitCaching &&
        compacted.length > 2 &&
        estimateContentTokens(compacted) >= settings.explicitCacheMinTokens
      ) {
        try {
          const prefix = compacted.slice(0, -1);
          cachedContentName = await this.geminiClient.createCachedContent({
            model,
            systemInstruction,
            contents: prefix,
            tools: declarations,
            ttlSeconds: 900
          });
          contentsToSend = [compacted[compacted.length - 1]];
        } catch {
          cachedContentName = undefined;
        }
      }

      const response = await withCooldownRetry(
        async () => {
          params.callbacks?.onRetryResume?.();
          return this.llm.streamGenerateContent(
            {
              model,
              contents: contentsToSend,
              systemInstruction: cachedContentName ? undefined : systemInstruction,
              tools: cachedContentName ? undefined : declarations,
              cachedContent: cachedContentName,
              signal: params.signal
            },
            {
              onText: params.callbacks?.onTextDelta,
              onThought: params.callbacks?.onThoughtDelta
            }
          );
        },
        {
          cooldownSeconds: settings.retryCooldownSeconds,
          maxRetries: 2,
          signal: params.signal,
          onWaiting: (info) => {
            new Notice(
              `${info.reason}. Waiting ${info.waitSeconds}s cooldown before retry (${info.attempt}/${info.maxRetries})...`,
              8000
            );
            params.callbacks?.onRetryWait?.(info);
          },
          onCountdown: (info) => {
            params.callbacks?.onRetryWait?.(info);
          }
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

      stats.toolCalls += response.toolCalls.length;
      if (response.toolCalls.length > 1) {
        stats.parallelBatchesSaved += response.toolCalls.length - 1;
      }
      params.callbacks?.onToolBatchStart?.(response.toolCalls);

      await this.batchUndo.snapshotForCalls(this.app, response.toolCalls);

      const results = await this.toolEngine.executeBatch(response.toolCalls, {
        concurrency: settings.parallelConcurrency,
        confirmWrites: settings.toolPolicy === "confirm_writes" ? params.confirmWrites : undefined,
        onToolStart: (call) => params.callbacks?.onToolStart?.(call),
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
