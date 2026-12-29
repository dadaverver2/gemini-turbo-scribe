import { App, FuzzySuggestModal, Modal, Notice, Setting, TAbstractFile, TFile, TFolder } from "obsidian";
import { GeminiClient } from "../services/geminiClient";

export class BatchWriteConfirmModal extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private writeCalls: Array<{ toolName: string; args: Record<string, unknown> }>,
    private onResolve: (approved: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", {
      text: `Confirm ${this.writeCalls.length} parallel write action(s)`
    });
    const list = contentEl.createEl("ul", { cls: "gts-confirm-list" });
    for (const c of this.writeCalls) {
      const target =
        (c.args.path as string) ||
        (c.args.filename as string) ||
        (Array.isArray(c.args.operations) ? `${c.args.operations.length} file ops` : "");
      list.createEl("li", { text: `${c.toolName}: ${target}` });
    }

    const btnRow = new Setting(contentEl);
    btnRow.addButton((b) =>
      b.setButtonText("Decline").onClick(() => {
        this.resolved = true;
        this.close();
        this.onResolve(false);
      })
    );
    btnRow.addButton((b) =>
      b
        .setButtonText("Approve All")
        .setCta()
        .onClick(() => {
          this.resolved = true;
          this.close();
          this.onResolve(true);
        })
    );
  }

  onClose(): void {
    if (!this.resolved) {
      this.onResolve(false);
    }
  }
}

export class GenerateImageModal extends Modal {
  private prompt = "";
  private filename = "";

  constructor(
    app: App,
    private client: GeminiClient,
    private getImageModel: () => string
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Generate Image with Gemini" });

    new Setting(contentEl).setName("Prompt").addTextArea((ta) => {
      ta.setPlaceholder("Describe the image...");
      ta.inputEl.rows = 4;
      ta.onChange((v) => {
        this.prompt = v;
      });
    });

    new Setting(contentEl).setName("Filename (optional)").addText((t) => {
      t.setPlaceholder("my-diagram");
      t.onChange((v) => {
        this.filename = v;
      });
    });

    new Setting(contentEl).addButton((btn) =>
      btn
        .setButtonText("Generate")
        .setCta()
        .onClick(async () => {
          if (!this.prompt.trim()) {
            new Notice("Enter a prompt first.");
            return;
          }
          btn.setDisabled(true);
          btn.setButtonText("Generating...");
          try {
            const img = await this.client.generateImage(this.getImageModel(), this.prompt.trim());
            const ext = img.mimeType.includes("jpeg") ? "jpg" : "png";
            const safe = (this.filename.trim() || `gemini-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "-");
            const folder = "Attachments";
            if (!this.app.vault.getAbstractFileByPath(folder)) {
              await this.app.vault.createFolder(folder);
            }
            const path = `${folder}/${safe}.${ext}`;
            const bin = atob(img.base64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            await this.app.vault.createBinary(path, bytes.buffer);
            new Notice(`Saved ${path}`);
            this.close();
          } catch (e) {
            new Notice(`Image generation failed: ${e instanceof Error ? e.message : String(e)}`);
            btn.setDisabled(false);
            btn.setButtonText("Generate");
          }
        })
    );
  }
}

const ATTACHABLE_EXTENSIONS = new Set([
  "md",
  "canvas",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "pdf",
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "webm"
]);

const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "m4a", "ogg", "webm"]);

export class FileSuggestModal extends FuzzySuggestModal<TAbstractFile> {
  constructor(app: App, private onSelectFile: (item: TAbstractFile) => void) {
    super(app);
    this.setPlaceholder("Attach a note, folder, canvas, image, PDF, or audio...");
  }

  getItems(): TAbstractFile[] {
    const folders = this.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder && f.path !== "/");
    const files = this.app.vault
      .getFiles()
      .filter((f) => ATTACHABLE_EXTENSIONS.has(f.extension.toLowerCase()));
    return [...folders, ...files];
  }

  getItemText(item: TAbstractFile): string {
    return item instanceof TFolder ? `📁 ${item.path}/` : item.path;
  }

  onChooseItem(item: TAbstractFile): void {
    this.onSelectFile(item);
  }
}

export class AudioSuggestModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private onSelectAudio: (file: TFile) => void) {
    super(app);
    this.setPlaceholder("Select an audio recording to transcribe...");
  }

  getItems(): TFile[] {
    return this.app.vault
      .getFiles()
      .filter((f) => AUDIO_EXTENSIONS.has(f.extension.toLowerCase()));
  }

  getItemText(item: TFile): string {
    return item.path;
  }

  onChooseItem(item: TFile): void {
    this.onSelectAudio(item);
  }
}

export class SessionSuggestModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    private sessions: TFile[],
    private onSelectSession: (file: TFile) => void
  ) {
    super(app);
    this.setPlaceholder("Load a past agent session...");
  }

  getItems(): TFile[] {
    return this.sessions;
  }

  getItemText(item: TFile): string {
    return item.basename;
  }

  onChooseItem(item: TFile): void {
    this.onSelectSession(item);
  }
}
