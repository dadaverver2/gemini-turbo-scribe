import { App, Notice, TFile, normalizePath } from "obsidian";
import { GeminiPart, GeminiTurboSettings } from "../types";
import { GeminiClient } from "./geminiClient";
import { MultiProviderClient } from "./llmProvider";

export class AgentsMdGenerator {
  constructor(
    private app: App,
    private llm: MultiProviderClient,
    private geminiClient: GeminiClient,
    private getSettings: () => GeminiTurboSettings
  ) {}

  async generate(options: { useGoogleFiles?: boolean; targetPath?: string } = {}): Promise<string> {
    const settings = this.getSettings();
    const targetPath = normalizePath(options.targetPath || "AGENTS.md");
    new Notice("Scanning vault to generate AGENTS.md...");

    const mdFiles = this.app.vault
      .getMarkdownFiles()
      .filter((f) => !f.path.startsWith(`${settings.historyFolder}/`) && !f.path.startsWith("gemini-scribe/"));

    // Group by top-level folder and collect tags/headings
    const folderCounts = new Map<string, number>();
    const tagCounts = new Map<string, number>();

    for (const f of mdFiles) {
      const top = f.path.includes("/") ? f.path.split("/")[0] : "(root)";
      folderCounts.set(top, (folderCounts.get(top) ?? 0) + 1);
      const cache = this.app.metadataCache.getFileCache(f);
      for (const t of cache?.tags ?? []) {
        tagCounts.set(t.tag, (tagCounts.get(t.tag) ?? 0) + 1);
      }
    }

    // Sample up to 20 recently modified notes in parallel for semantic/topic grounding
    const sorted = [...mdFiles].sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 20);
    const samples = await Promise.all(
      sorted.map(async (f) => {
        const text = await this.app.vault.cachedRead(f);
        return `### ${f.path}\n${text.slice(0, 600).trim()}`;
      })
    );

    const folderSummary = Array.from(folderCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `- ${k}: ${v} notes`)
      .join("\n");

    const topTags = Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([k, v]) => `${k} (${v})`)
      .join(", ");

    const digest = [
      `Total Markdown notes: ${mdFiles.length}`,
      `Top-level folders:\n${folderSummary}`,
      topTags ? `Top tags: ${topTags}` : "",
      `Recent note excerpts:\n\n${samples.join("\n\n")}`
    ]
      .filter(Boolean)
      .join("\n\n");

    const instruction =
      "Create a concise, well-structured AGENTS.md file for this Obsidian vault. Include sections: # AGENTS.md, ## Vault Overview, ## Organization, ## Key Topics, ## User Preferences, and ## Custom Instructions. Match the primary language of the notes.";

    let uploadedName: string | null = null;
    const parts: GeminiPart[] = [];

    if (options.useGoogleFiles && settings.provider === "gemini") {
      try {
        const uploaded = await this.geminiClient.uploadFile({
          content: digest,
          mimeType: "text/plain",
          displayName: "vault-digest.txt"
        });
        uploadedName = uploaded.name;
        parts.push({ fileData: { mimeType: uploaded.mimeType, fileUri: uploaded.uri } });
        parts.push({ text: instruction });
      } catch {
        // Graceful fallback to inline digest if Files API is unavailable
        parts.push({ text: `${instruction}\n\n${digest.slice(0, 24000)}` });
      }
    } else {
      parts.push({ text: `${instruction}\n\n${digest.slice(0, 24000)}` });
    }

    try {
      const res = await this.llm.generateContent({
        model: settings.models.chat,
        contents: [{ role: "user", parts }],
        temperature: 0.3
      });

      const generated = res.text.trim();
      if (!generated) throw new Error("Empty AGENTS.md returned by model.");

      const existing = this.app.vault.getAbstractFileByPath(targetPath);
      if (existing instanceof TFile) {
        await this.app.vault.modify(existing, generated);
      } else {
        await this.app.vault.create(targetPath, generated);
      }
      new Notice(`Generated ${targetPath} (${mdFiles.length} notes analyzed).`);
      return targetPath;
    } finally {
      if (uploadedName) {
        void this.geminiClient.deleteGoogleFile(uploadedName).catch(() => undefined);
      }
    }
  }
}
