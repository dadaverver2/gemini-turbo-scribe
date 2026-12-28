import { App, normalizePath, requestUrl } from "obsidian";
import { GeminiClient } from "../services/geminiClient";
import { ToolEngine } from "./toolEngine";

function htmlToCompactText(html: string, maxChars: number): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ");
  const text = withoutScripts
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxChars ? text.slice(0, maxChars) + "...[truncated]" : text;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function registerWebAndMediaTools(
  engine: ToolEngine,
  app: App,
  client: GeminiClient,
  getModels: () => { fast: string; image: string }
): void {
  // 11. web_search (uses Gemini native Google Search grounding on fast model)
  engine.register({
    isWrite: false,
    group: "web_media",
    declaration: {
      name: "web_search",
      description: "Search the web using Google Search grounding for current information.",
      parameters: {
        type: "OBJECT",
        properties: {
          query: { type: "STRING", description: "Search query." }
        },
        required: ["query"]
      }
    },
    execute: async (args) => {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("query is required");
      const { fast } = getModels();
      const res = await client.generateContent({
        model: fast,
        useGoogleSearch: true,
        contents: [
          {
            role: "user",
            parts: [{ text: `Answer concisely with key facts and sources for: ${query}` }]
          }
        ],
        temperature: 0.2,
        maxOutputTokens: 1024
      });
      return { query, answer: res.text };
    }
  });

  // 12. fetch_url
  engine.register({
    isWrite: false,
    group: "web_media",
    declaration: {
      name: "fetch_url",
      description: "Fetch a webpage and extract clean compact text.",
      parameters: {
        type: "OBJECT",
        properties: {
          url: { type: "STRING" },
          max_chars: { type: "INTEGER", description: "Max chars to return (default 6000)." }
        },
        required: ["url"]
      }
    },
    execute: async (args) => {
      const url = String(args.url ?? "").trim();
      if (!/^https?:\/\//i.test(url)) throw new Error("URL must start with http:// or https://");
      const maxChars = typeof args.max_chars === "number" ? Math.min(15000, args.max_chars) : 6000;
      const res = await requestUrl({ url, method: "GET" });
      if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
      return { url, content: htmlToCompactText(res.text, maxChars) };
    }
  });

  // 13. generate_image
  engine.register({
    isWrite: true,
    group: "web_media",
    getLockKeys: (args) => (typeof args.filename === "string" ? [String(args.filename)] : ["__img__"]),
    declaration: {
      name: "generate_image",
      description: "Generate an image with Gemini and save it to the vault, returning an embed link.",
      parameters: {
        type: "OBJECT",
        properties: {
          prompt: { type: "STRING", description: "Detailed image prompt." },
          filename: { type: "STRING", description: "Optional filename without extension." },
          folder: { type: "STRING", description: "Optional vault folder (default 'Attachments')." }
        },
        required: ["prompt"]
      }
    },
    execute: async (args) => {
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) throw new Error("prompt is required");
      const { image } = getModels();
      const img = await client.generateImage(image, prompt);

      const ext = img.mimeType.includes("jpeg") ? "jpg" : img.mimeType.includes("webp") ? "webp" : "png";
      const safeName = (typeof args.filename === "string" && args.filename.trim()
        ? args.filename.trim()
        : `gemini-img-${Date.now()}`
      ).replace(/[^a-zA-Z0-9_-]/g, "-");
      const folder = normalizePath(
        typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "Attachments"
      );

      if (!app.vault.getAbstractFileByPath(folder)) {
        await app.vault.createFolder(folder);
      }
      const fullPath = normalizePath(`${folder}/${safeName}.${ext}`);
      await app.vault.createBinary(fullPath, base64ToArrayBuffer(img.base64));
      return { path: fullPath, embed: `![[${fullPath}]]` };
    }
  });
}
