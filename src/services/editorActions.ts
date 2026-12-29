import { App, Editor, Modal, Notice, Setting, TFile } from "obsidian";
import { GeminiTurboSettings } from "../types";
import { MultiProviderClient } from "./llmProvider";

export class EditorActionService {
  constructor(
    private app: App,
    private client: MultiProviderClient,
    private getSettings: () => GeminiTurboSettings
  ) {}

  async summarizeActiveFile(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!(file instanceof TFile)) {
      new Notice("Open a markdown note first.");
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const capped = content.length > 18000 ? content.slice(0, 18000) + "\n...[truncated]" : content;
    const settings = this.getSettings();

    new Notice(`Summarizing ${file.basename}...`);
    const res = await this.client.generateContent({
      model: settings.models.fast,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Summarize this note concisely in 2-4 sentences in the note's language. Return only the summary text.\n\nTitle: ${file.basename}\n\n${capped}`
            }
          ]
        }
      ],
      temperature: 0.2,
      maxOutputTokens: 300
    });

    const summary = res.text.trim();
    if (!summary) {
      new Notice("Empty summary returned.");
      return;
    }

    const key = settings.summaryFrontmatterKey || "summary";
    await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
      fm[key] = summary;
    });
    new Notice(`Summary saved to frontmatter "${key}".`);
  }

  async rewriteSelection(editor: Editor): Promise<void> {
    const selection = editor.getSelection();
    if (!selection.trim()) {
      new Notice("Select some text first.");
      return;
    }

    new RewritePromptModal(this.app, async (instruction) => {
      const settings = this.getSettings();
      new Notice("Rewriting selection...");
      const res = await this.client.generateContent({
        model: settings.models.fast,
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Rewrite the following text according to this instruction: "${instruction}". Return ONLY the rewritten text without quotes or explanations.\n\n${selection}`
              }
            ]
          }
        ],
        temperature: 0.3
      });
      if (res.text.trim()) {
        editor.replaceSelection(res.text.trim());
        new Notice("Selection rewritten.");
      }
    }).open();
  }

  async explainSelection(editor: Editor, onResult: (question: string, answer: string) => void): Promise<void> {
    const selection = editor.getSelection();
    if (!selection.trim()) {
      new Notice("Select some text first.");
      return;
    }
    const settings = this.getSettings();
    new Notice("Explaining selection...");
    const res = await this.client.generateContent({
      model: settings.models.fast,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Explain this clearly and concisely (matching the text's language):\n\n${selection}`
            }
          ]
        }
      ],
      temperature: 0.3,
      maxOutputTokens: 800
    });
    onResult(`Explain: "${selection.slice(0, 120)}${selection.length > 120 ? "..." : ""}"`, res.text.trim());
  }

  async generateInlineCompletion(prefix: string, suffix: string): Promise<string> {
    const settings = this.getSettings();
    const res = await this.client.generateContent({
      model: settings.models.completions,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Complete the markdown text naturally at <CURSOR>. Return ONLY the continuation (max 1-2 sentences), no markdown fences or commentary.\n\n${prefix.slice(-1200)}<CURSOR>${suffix.slice(0, 300)}`
            }
          ]
        }
      ],
      temperature: 0.2,
      maxOutputTokens: 80
    });
    return res.text.replace(/^\n+/, "");
  }
}

class RewritePromptModal extends Modal {
  private instruction = "Improve clarity, grammar, and structure";

  constructor(app: App, private onSubmit: (instruction: string) => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Rewrite Selection" });
    new Setting(contentEl).setName("Instruction").addText((text) =>
      text
        .setValue(this.instruction)
        .onChange((v) => {
          this.instruction = v;
        })
    );
    new Setting(contentEl).addButton((btn) =>
      btn
        .setButtonText("Rewrite")
        .setCta()
        .onClick(async () => {
          this.close();
          await this.onSubmit(this.instruction);
        })
    );
  }
}
