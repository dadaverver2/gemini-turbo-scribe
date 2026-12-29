import { App, Editor, Modal, Notice, Setting, TFile, normalizePath } from "obsidian";
import { GeminiTurboSettings } from "../types";
import { MultiProviderClient } from "./llmProvider";

const AUDIO_MIMES: Record<string, string> = {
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
      new Notice("Generating rewrite preview...");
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
      const rewritten = res.text.trim();
      if (!rewritten) {
        new Notice("Empty rewrite returned.");
        return;
      }
      new RewriteDiffModal(this.app, selection, rewritten, () => {
        editor.replaceSelection(rewritten);
        new Notice("Selection rewritten.");
      }).open();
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

  async transcribeAudioFile(file: TFile): Promise<void> {
    const settings = this.getSettings();
    if (settings.provider !== "gemini") {
      new Notice("Audio transcription requires Google Gemini as the active provider.");
      return;
    }
    const mime = AUDIO_MIMES[file.extension.toLowerCase()];
    if (!mime) {
      new Notice(`Unsupported audio format: .${file.extension}`);
      return;
    }

    new Notice(`Transcribing & summarizing ${file.basename}...`);
    const buf = await this.app.vault.readBinary(file);
    const res = await this.client.generateContent({
      model: settings.models.chat,
      contents: [
        {
          role: "user",
          parts: [
            { inlineData: { mimeType: mime, data: arrayBufferToBase64(buf) } },
            {
              text: "Transcribe this audio accurately and create a structured Markdown study note with: ## Summary, ## Key Points, and ## Full Transcript. Match the spoken language."
            }
          ]
        }
      ]
    });

    const output = res.text.trim();
    if (!output) {
      new Notice("Empty transcription returned.");
      return;
    }

    const parent = file.parent?.path ? `${file.parent.path}/` : "";
    const outPath = normalizePath(`${parent}${file.basename} - Transcript.md`);
    const fullNote = `# ${file.basename}\n\n![[${file.path}]]\n\n${output}`;
    const existing = this.app.vault.getAbstractFileByPath(outPath);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, fullNote);
    } else {
      await this.app.vault.create(outPath, fullNote);
    }
    new Notice(`Created ${outPath}`);
  }
}

class RewritePromptModal extends Modal {
  private instruction = "Improve clarity, grammar, and structure";

  constructor(app: App, private onSubmit: (instruction: string) => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    new Setting(contentEl).setName("Rewrite Selection").setHeading();
    new Setting(contentEl).setName("Instruction").addText((text) =>
      text
        .setValue(this.instruction)
        .onChange((v) => {
          this.instruction = v;
        })
    );
    new Setting(contentEl).addButton((btn) =>
      btn
        .setButtonText("Preview Rewrite")
        .setCta()
        .onClick(async () => {
          this.close();
          await this.onSubmit(this.instruction);
        })
    );
  }
}

class RewriteDiffModal extends Modal {
  constructor(
    app: App,
    private before: string,
    private after: string,
    private onApply: () => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    new Setting(contentEl).setName("Review Rewrite").setHeading();

    const diffWrap = contentEl.createDiv({ cls: "gts-diff-wrap" });
    diffWrap.createEl("div", { text: "Original", cls: "gts-diff-label" });
    diffWrap.createEl("pre", { text: this.before, cls: "gts-diff-before" });
    diffWrap.createEl("div", { text: "Rewritten", cls: "gts-diff-label" });
    diffWrap.createEl("pre", { text: this.after, cls: "gts-diff-after" });

    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText("Apply Rewrite")
          .setCta()
          .onClick(() => {
            this.close();
            this.onApply();
          })
      );
  }
}
