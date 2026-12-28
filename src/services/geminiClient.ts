import { requestUrl } from "obsidian";
import {
  FunctionDeclaration,
  GeminiContent,
  GeminiPart,
  StreamCallbacks,
  ToolCallItem
} from "../types";

const BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const UPLOAD_URL = "https://generativelanguage.googleapis.com/upload/v1beta";

export interface GenerateResponse {
  text: string;
  thoughts: string;
  toolCalls: ToolCallItem[];
  rawParts: GeminiPart[];
  usage: {
    promptTokenCount: number;
    cachedContentTokenCount: number;
    candidatesTokenCount: number;
  };
}

export interface GenerateOptions {
  model: string;
  contents: GeminiContent[];
  systemInstruction?: string;
  tools?: FunctionDeclaration[];
  cachedContent?: string;
  useGoogleSearch?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

interface RawGeminiResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

export class GeminiClient {
  constructor(private getApiKey: () => string) {}

  private requireKey(): string {
    const key = this.getApiKey().trim();
    if (!key) {
      throw new Error("Gemini API key is not configured. Open plugin settings to add it.");
    }
    return key;
  }

  async listModels(): Promise<Array<{ id: string; label: string; supportsImage?: boolean }>> {
    const key = this.requireKey();
    const res = await requestUrl({
      url: `${BASE_URL}/models?key=${encodeURIComponent(key)}`,
      method: "GET"
    });
    if (res.status >= 400) {
      throw new Error(`Failed to fetch models (${res.status}): ${res.text}`);
    }
    const json = res.json as {
      models?: Array<{
        name: string;
        displayName?: string;
        supportedGenerationMethods?: string[];
      }>;
    };
    return (json.models ?? [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
      .map((m) => {
        const id = m.name.replace(/^models\//, "");
        return {
          id,
          label: m.displayName || id,
          supportsImage: id.includes("image") || id.includes("banana")
        };
      })
      .filter((m) => m.id.includes("gemini") || m.id.includes("gemma"));
  }

  /**
   * Creates an explicit Gemini CachedContent resource (for large contexts >= 32k tokens).
   * Disabled by default for free-tier API keys; caller checks enableExplicitCaching.
   */
  async createCachedContent(opts: {
    model: string;
    systemInstruction?: string;
    contents: GeminiContent[];
    tools?: FunctionDeclaration[];
    ttlSeconds?: number;
  }): Promise<string> {
    const key = this.requireKey();
    const body: Record<string, unknown> = {
      model: opts.model.startsWith("models/") ? opts.model : `models/${opts.model}`,
      contents: opts.contents,
      ttl: `${opts.ttlSeconds ?? 1800}s`
    };
    if (opts.systemInstruction) {
      body.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
    }
    if (opts.tools && opts.tools.length > 0) {
      body.tools = [{ functionDeclarations: opts.tools }];
    }

    const res = await requestUrl({
      url: `${BASE_URL}/cachedContents?key=${encodeURIComponent(key)}`,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    if (res.status >= 400) {
      throw new Error(`Context cache failed (${res.status}): ${res.text}`);
    }
    const json = res.json as { name?: string };
    if (!json.name) throw new Error("Missing cachedContents name in response");
    return json.name;
  }

  /**
   * Uploads text/binary data to the Google Gemini Files API for large vault analysis.
   */
  async uploadFile(opts: {
    content: ArrayBuffer | string;
    mimeType: string;
    displayName: string;
  }): Promise<{ uri: string; name: string; mimeType: string }> {
    const key = this.requireKey();
    const rawBytes =
      typeof opts.content === "string"
        ? new TextEncoder().encode(opts.content)
        : new Uint8Array(opts.content);

    const res = await requestUrl({
      url: `${UPLOAD_URL}/files?key=${encodeURIComponent(key)}`,
      method: "POST",
      headers: {
        "Content-Type": opts.mimeType,
        "X-Goog-Upload-Protocol": "raw",
        "X-Goog-Upload-File-Name": opts.displayName
      },
      body: rawBytes.buffer
    });

    if (res.status >= 400) {
      throw new Error(`Google Files upload failed (${res.status}): ${res.text}`);
    }
    const json = res.json as { file?: { uri?: string; name?: string; mimeType?: string } };
    if (!json.file?.uri || !json.file?.name) {
      throw new Error("Invalid Google Files API response");
    }
    return {
      uri: json.file.uri,
      name: json.file.name,
      mimeType: json.file.mimeType || opts.mimeType
    };
  }

  async deleteGoogleFile(fileName: string): Promise<void> {
    const key = this.requireKey();
    const norm = fileName.startsWith("files/") ? fileName : `files/${fileName}`;
    await requestUrl({
      url: `${BASE_URL}/${norm}?key=${encodeURIComponent(key)}`,
      method: "DELETE"
    });
  }

  private buildBody(opts: GenerateOptions): Record<string, unknown> {
    const body: Record<string, unknown> = {
      contents: opts.contents
    };
    if (opts.cachedContent) {
      body.cachedContent = opts.cachedContent;
    } else {
      if (opts.systemInstruction) {
        body.systemInstruction = {
          parts: [{ text: opts.systemInstruction }]
        };
      }
      const toolsPayload: Array<Record<string, unknown>> = [];
      if (opts.tools && opts.tools.length > 0) {
        toolsPayload.push({ functionDeclarations: opts.tools });
      }
      if (opts.useGoogleSearch) {
        toolsPayload.push({ googleSearch: {} });
      }
      if (toolsPayload.length > 0) {
        body.tools = toolsPayload;
      }
    }

    const generationConfig: Record<string, unknown> = {};
    if (opts.temperature !== undefined) generationConfig.temperature = opts.temperature;
    if (opts.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = opts.maxOutputTokens;
    if (Object.keys(generationConfig).length > 0) {
      body.generationConfig = generationConfig;
    }
    return body;
  }

  async generateContent(opts: GenerateOptions): Promise<GenerateResponse> {
    const key = this.requireKey();
    const url = `${BASE_URL}/models/${encodeURIComponent(opts.model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await requestUrl({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.buildBody(opts))
    });
    if (res.status >= 400) {
      throw new Error(`Gemini API error (${res.status}): ${res.text}`);
    }
    return this.parseCandidate(res.json as RawGeminiResponse);
  }

  async streamGenerateContent(
    opts: GenerateOptions,
    callbacks: StreamCallbacks
  ): Promise<GenerateResponse> {
    const key = this.requireKey();
    const url = `${BASE_URL}/models/${encodeURIComponent(opts.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`;

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(this.buildBody(opts)),
      signal: opts.signal
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini API error (${response.status}): ${errText}`);
    }

    if (!response.body) {
      const json = (await response.json()) as RawGeminiResponse;
      return this.parseCandidate(json);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    let thoughts = "";
    const rawParts: GeminiPart[] = [];
    const toolCalls: ToolCallItem[] = [];
    let usage = {
      promptTokenCount: 0,
      cachedContentTokenCount: 0,
      candidatesTokenCount: 0
    };

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") return;

      try {
        const chunk = JSON.parse(payload) as RawGeminiResponse;
        if (chunk.usageMetadata) {
          usage = {
            promptTokenCount: chunk.usageMetadata.promptTokenCount ?? usage.promptTokenCount,
            cachedContentTokenCount:
              chunk.usageMetadata.cachedContentTokenCount ?? usage.cachedContentTokenCount,
            candidatesTokenCount:
              chunk.usageMetadata.candidatesTokenCount ?? usage.candidatesTokenCount
          };
        }
        const parts = chunk.candidates?.[0]?.content?.parts ?? [];
        for (const part of parts) {
          rawParts.push(part);
          if (part.thought && part.text) {
            thoughts += part.text;
            callbacks.onThought?.(part.text);
          } else if (part.text) {
            text += part.text;
            callbacks.onText?.(part.text);
          } else if (part.functionCall) {
            toolCalls.push({
              id: part.functionCall.id,
              name: part.functionCall.name,
              args: part.functionCall.args ?? {},
              thoughtSignature: part.thoughtSignature
            });
          }
        }
      } catch {
        // Ignore partial/malformed SSE chunk
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        processLine(line);
      }
    }
    if (buffer.trim()) {
      processLine(buffer);
    }

    return { text, thoughts, toolCalls, rawParts, usage };
  }

  async generateImage(
    model: string,
    prompt: string
  ): Promise<{ mimeType: string; base64: string; text?: string }> {
    const key = this.requireKey();
    const url = `${BASE_URL}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await requestUrl({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ["IMAGE", "TEXT"]
        }
      })
    });
    if (res.status >= 400) {
      throw new Error(`Image generation error (${res.status}): ${res.text}`);
    }
    const resJson = res.json as RawGeminiResponse;
    const parts = resJson.candidates?.[0]?.content?.parts ?? [];
    let imageData: { mimeType: string; data: string } | undefined;
    let text = "";
    for (const p of parts) {
      if (p.inlineData?.data) {
        imageData = p.inlineData;
      } else if (p.text) {
        text += p.text;
      }
    }
    if (!imageData) {
      throw new Error(text || "Model did not return an image.");
    }
    return { mimeType: imageData.mimeType, base64: imageData.data, text };
  }

  private parseCandidate(json: RawGeminiResponse): GenerateResponse {
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    let text = "";
    let thoughts = "";
    const toolCalls: ToolCallItem[] = [];
    for (const part of parts) {
      if (part.thought && part.text) {
        thoughts += part.text;
      } else if (part.text) {
        text += part.text;
      } else if (part.functionCall) {
        toolCalls.push({
          id: part.functionCall.id,
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
          thoughtSignature: part.thoughtSignature
        });
      }
    }
    const um = json.usageMetadata ?? {};
    return {
      text,
      thoughts,
      toolCalls,
      rawParts: parts,
      usage: {
        promptTokenCount: um.promptTokenCount ?? 0,
        cachedContentTokenCount: um.cachedContentTokenCount ?? 0,
        candidatesTokenCount: um.candidatesTokenCount ?? 0
      }
    };
  }
}
