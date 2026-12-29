import { requestUrl } from "obsidian";
import {
  FunctionDeclaration,
  GeminiContent,
  GeminiTurboSettings,
  ProviderType,
  StreamCallbacks,
  ToolCallItem
} from "../types";
import { GeminiClient, GenerateOptions, GenerateResponse } from "./geminiClient";

export function normalizeSchemaTypes(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(normalizeSchemaTypes);
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (k === "type" && typeof v === "string") {
        out[k] = v.toLowerCase();
      } else {
        out[k] = normalizeSchemaTypes(v);
      }
    }
    return out;
  }
  return obj;
}

export class MultiProviderClient {
  constructor(
    private geminiClient: GeminiClient,
    private getSettings: () => GeminiTurboSettings,
    private getProviderKey: (provider: ProviderType) => string
  ) {}

  async listModels(): Promise<Array<{ id: string; label: string; supportsImage?: boolean }>> {
    const settings = this.getSettings();
    if (settings.provider === "gemini") {
      return this.geminiClient.listModels();
    }

    if (settings.provider === "ollama") {
      const base = (settings.ollamaBaseUrl || "http://localhost:11434").replace(/\/$/, "");
      const res = await requestUrl({ url: `${base}/api/tags`, method: "GET" });
      if (res.status >= 400) throw new Error(`Ollama error (${res.status}): ${res.text}`);
      const json = res.json as { models?: Array<{ name: string }> };
      return (json.models ?? []).map((m) => ({ id: m.name, label: m.name }));
    }

    if (settings.provider === "openai") {
      const key = this.getProviderKey("openai");
      const base = (settings.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");
      const res = await requestUrl({
        url: `${base}/models`,
        method: "GET",
        headers: key ? { Authorization: `Bearer ${key}` } : {}
      });
      if (res.status >= 400) throw new Error(`OpenAI models error (${res.status}): ${res.text}`);
      const json = res.json as { data?: Array<{ id: string }> };
      return (json.data ?? []).slice(0, 60).map((m) => ({ id: m.id, label: m.id }));
    }

    // Anthropic curated list (no public unauthenticated /models endpoint required)
    return [
      { id: "claude-sonnet-4-20250514", label: "Claude Sonnet 4" },
      { id: "claude-3-7-sonnet-20250219", label: "Claude 3.7 Sonnet" },
      { id: "claude-3-5-haiku-20241022", label: "Claude 3.5 Haiku" }
    ];
  }

  async streamGenerateContent(
    opts: GenerateOptions,
    callbacks: StreamCallbacks
  ): Promise<GenerateResponse> {
    const provider = this.getSettings().provider;
    if (provider === "gemini") {
      return this.geminiClient.streamGenerateContent(opts, callbacks);
    }
    if (provider === "openai") {
      return this.streamOpenAI(opts, callbacks);
    }
    if (provider === "ollama") {
      return this.streamOllama(opts, callbacks);
    }
    return this.streamAnthropic(opts, callbacks);
  }

  async generateContent(opts: GenerateOptions): Promise<GenerateResponse> {
    const provider = this.getSettings().provider;
    if (provider === "gemini") {
      return this.geminiClient.generateContent(opts);
    }
    return this.streamGenerateContent(opts, {});
  }

  private toOpenAIMessages(opts: GenerateOptions): Array<Record<string, unknown>> {
    const msgs: Array<Record<string, unknown>> = [];
    if (opts.systemInstruction) {
      msgs.push({ role: "system", content: opts.systemInstruction });
    }
    for (const c of opts.contents) {
      const textParts = c.parts.filter((p) => typeof p.text === "string").map((p) => p.text!).join("\n");
      const fnCalls = c.parts.filter((p) => p.functionCall).map((p) => p.functionCall!);
      const fnResps = c.parts.filter((p) => p.functionResponse).map((p) => p.functionResponse!);

      if (c.role === "model") {
        const msg: Record<string, unknown> = {
          role: "assistant",
          content: textParts || null
        };
        if (fnCalls.length > 0) {
          msg.tool_calls = fnCalls.map((fc, idx) => ({
            id: fc.id || `call_${idx}_${fc.name}`,
            type: "function",
            function: { name: fc.name, arguments: JSON.stringify(fc.args ?? {}) }
          }));
        }
        msgs.push(msg);
      } else if (fnResps.length > 0) {
        for (const fr of fnResps) {
          msgs.push({
            role: "tool",
            tool_call_id: fr.id || `call_0_${fr.name}`,
            content: JSON.stringify(fr.response)
          });
        }
      } else {
        const imgParts = c.parts.filter((p) => p.inlineData && p.inlineData.mimeType.startsWith("image/"));
        if (imgParts.length > 0) {
          const contentArr: Array<Record<string, unknown>> = [{ type: "text", text: textParts }];
          for (const img of imgParts) {
            contentArr.push({
              type: "image_url",
              image_url: { url: `data:${img.inlineData!.mimeType};base64,${img.inlineData!.data}` }
            });
          }
          msgs.push({ role: "user", content: contentArr });
        } else {
          msgs.push({ role: "user", content: textParts });
        }
      }
    }
    return msgs;
  }

  private toOpenAITools(tools?: FunctionDeclaration[]): Array<Record<string, unknown>> | undefined {
    if (!tools || tools.length === 0) return undefined;
    return tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: normalizeSchemaTypes(t.parameters)
      }
    }));
  }

  private async streamOpenAI(opts: GenerateOptions, callbacks: StreamCallbacks): Promise<GenerateResponse> {
    const settings = this.getSettings();
    const key = this.getProviderKey("openai");
    if (!key) throw new Error("OpenAI/OpenRouter API key is not configured in Settings.");
    const base = (settings.openaiBaseUrl || "https://api.openai.com/v1").replace(/\/$/, "");

    const body: Record<string, unknown> = {
      model: opts.model,
      messages: this.toOpenAIMessages(opts),
      stream: true,
      stream_options: { include_usage: true }
    };
    const tools = this.toOpenAITools(opts.tools);
    if (tools) body.tools = tools;
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.maxOutputTokens !== undefined) body.max_tokens = opts.maxOutputTokens;

    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify(body),
      signal: opts.signal
    });

    if (!response.ok) {
      throw new Error(`OpenAI API error (${response.status}): ${await response.text()}`);
    }
    if (!response.body) {
      throw new Error("Empty response body from OpenAI-compatible API");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    const pendingCalls = new Map<number, { id: string; name: string; argsStr: string }>();
    let usage = { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0 };

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      try {
        const chunk = JSON.parse(payload) as {
          choices?: Array<{
            delta?: {
              content?: string;
              tool_calls?: Array<{
                index: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        if (chunk.usage) {
          usage = {
            promptTokenCount: chunk.usage.prompt_tokens ?? usage.promptTokenCount,
            cachedContentTokenCount: 0,
            candidatesTokenCount: chunk.usage.completion_tokens ?? usage.candidatesTokenCount
          };
        }
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.content) {
          text += delta.content;
          callbacks.onText?.(delta.content);
        }
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const cur = pendingCalls.get(tc.index) ?? {
              id: tc.id || `call_${tc.index}`,
              name: tc.function?.name || "",
              argsStr: ""
            };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name = tc.function.name;
            if (tc.function?.arguments) cur.argsStr += tc.function.arguments;
            pendingCalls.set(tc.index, cur);
          }
        }
      } catch {
        // Ignore partial chunk
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const l of lines) processLine(l);
    }
    if (buffer.trim()) processLine(buffer);

    const toolCalls: ToolCallItem[] = [];
    const rawParts = [];
    if (text) rawParts.push({ text });
    for (const tc of pendingCalls.values()) {
      let args: Record<string, unknown> = {};
      try {
        args = tc.argsStr ? (JSON.parse(tc.argsStr) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      toolCalls.push({ id: tc.id, name: tc.name, args });
      rawParts.push({ functionCall: { id: tc.id, name: tc.name, args } });
    }

    return { text, thoughts: "", toolCalls, rawParts, usage };
  }

  private async streamOllama(opts: GenerateOptions, callbacks: StreamCallbacks): Promise<GenerateResponse> {
    const base = (this.getSettings().ollamaBaseUrl || "http://localhost:11434").replace(/\/$/, "");
    const body: Record<string, unknown> = {
      model: opts.model,
      messages: this.toOpenAIMessages(opts),
      stream: true
    };
    const tools = this.toOpenAITools(opts.tools);
    if (tools) body.tools = tools;

    const response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal
    });
    if (!response.ok) {
      throw new Error(`Ollama API error (${response.status}): ${await response.text()}`);
    }
    if (!response.body) throw new Error("Empty response body from Ollama");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    const toolCalls: ToolCallItem[] = [];
    let usage = { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0 };

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const chunk = JSON.parse(trimmed) as {
          message?: {
            content?: string;
            tool_calls?: Array<{ function?: { name?: string; arguments?: Record<string, unknown> } }>;
          };
          done?: boolean;
          prompt_eval_count?: number;
          eval_count?: number;
        };
        if (chunk.message?.content) {
          text += chunk.message.content;
          callbacks.onText?.(chunk.message.content);
        }
        if (chunk.message?.tool_calls) {
          for (let i = 0; i < chunk.message.tool_calls.length; i++) {
            const tc = chunk.message.tool_calls[i];
            if (tc.function?.name) {
              toolCalls.push({
                id: `ollama_${Date.now()}_${i}`,
                name: tc.function.name,
                args: tc.function.arguments ?? {}
              });
            }
          }
        }
        if (chunk.done) {
          usage = {
            promptTokenCount: chunk.prompt_eval_count ?? 0,
            cachedContentTokenCount: 0,
            candidatesTokenCount: chunk.eval_count ?? 0
          };
        }
      } catch {
        // Ignore partial chunk
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const l of lines) processLine(l);
    }
    if (buffer.trim()) processLine(buffer);

    const rawParts = [];
    if (text) rawParts.push({ text });
    for (const tc of toolCalls) {
      rawParts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.args } });
    }
    return { text, thoughts: "", toolCalls, rawParts, usage };
  }

  private async streamAnthropic(opts: GenerateOptions, callbacks: StreamCallbacks): Promise<GenerateResponse> {
    const key = this.getProviderKey("anthropic");
    if (!key) throw new Error("Anthropic API key is not configured in Settings.");

    const messages: Array<Record<string, unknown>> = [];
    for (const c of opts.contents) {
      const contentBlocks: Array<Record<string, unknown>> = [];
      for (const p of c.parts) {
        if (p.text) contentBlocks.push({ type: "text", text: p.text });
        if (p.functionCall) {
          contentBlocks.push({
            type: "tool_use",
            id: p.functionCall.id || `toolu_${p.functionCall.name}`,
            name: p.functionCall.name,
            input: p.functionCall.args ?? {}
          });
        }
        if (p.functionResponse) {
          contentBlocks.push({
            type: "tool_result",
            tool_use_id: p.functionResponse.id || `toolu_${p.functionResponse.name}`,
            content: JSON.stringify(p.functionResponse.response)
          });
        }
      }
      if (contentBlocks.length > 0) {
        messages.push({ role: c.role === "model" ? "assistant" : "user", content: contentBlocks });
      }
    }

    const body: Record<string, unknown> = {
      model: opts.model,
      max_tokens: opts.maxOutputTokens ?? 4096,
      messages,
      stream: true
    };
    if (opts.systemInstruction) body.system = opts.systemInstruction;
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: normalizeSchemaTypes(t.parameters)
      }));
    }

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify(body),
      signal: opts.signal
    });
    if (!response.ok) {
      throw new Error(`Anthropic API error (${response.status}): ${await response.text()}`);
    }
    if (!response.body) throw new Error("Empty response body from Anthropic");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    const toolCalls: ToolCallItem[] = [];
    const activeBlocks = new Map<number, { id: string; name: string; jsonBuf: string }>();
    let usage = { promptTokenCount: 0, cachedContentTokenCount: 0, candidatesTokenCount: 0 };

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload) return;
      try {
        const ev = JSON.parse(payload) as {
          type?: string;
          index?: number;
          content_block?: { type?: string; id?: string; name?: string };
          delta?: { type?: string; text?: string; partial_json?: string };
          message?: { usage?: { input_tokens?: number } };
          usage?: { output_tokens?: number };
        };
        if (ev.type === "message_start" && ev.message?.usage) {
          usage.promptTokenCount = ev.message.usage.input_tokens ?? 0;
        } else if (ev.type === "message_delta" && ev.usage) {
          usage.candidatesTokenCount = ev.usage.output_tokens ?? usage.candidatesTokenCount;
        } else if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use" && ev.index !== undefined) {
          activeBlocks.set(ev.index, {
            id: ev.content_block.id || `toolu_${ev.index}`,
            name: ev.content_block.name || "",
            jsonBuf: ""
          });
        } else if (ev.type === "content_block_delta") {
          if (ev.delta?.type === "text_delta" && ev.delta.text) {
            text += ev.delta.text;
            callbacks.onText?.(ev.delta.text);
          } else if (ev.delta?.type === "input_json_delta" && ev.delta.partial_json && ev.index !== undefined) {
            const b = activeBlocks.get(ev.index);
            if (b) b.jsonBuf += ev.delta.partial_json;
          }
        } else if (ev.type === "content_block_stop" && ev.index !== undefined) {
          const b = activeBlocks.get(ev.index);
          if (b) {
            let args: Record<string, unknown> = {};
            try {
              args = b.jsonBuf ? (JSON.parse(b.jsonBuf) as Record<string, unknown>) : {};
            } catch {
              args = {};
            }
            toolCalls.push({ id: b.id, name: b.name, args });
            activeBlocks.delete(ev.index);
          }
        }
      } catch {
        // Ignore partial chunk
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const l of lines) processLine(l);
    }
    if (buffer.trim()) processLine(buffer);

    const rawParts = [];
    if (text) rawParts.push({ text });
    for (const tc of toolCalls) {
      rawParts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.args } });
    }
    return { text, thoughts: "", toolCalls, rawParts, usage };
  }
}
