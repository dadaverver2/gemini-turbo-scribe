import { App, TFile, normalizePath } from "obsidian";
import { ToolCallItem } from "../types";

export interface FileSnapshot {
  path: string;
  existed: boolean;
  previousContent: string;
}

export class BatchUndoManager {
  private lastBatch: FileSnapshot[] = [];

  hasUndo(): boolean {
    return this.lastBatch.length > 0;
  }

  getCount(): number {
    return this.lastBatch.length;
  }

  async snapshotForCalls(app: App, calls: ToolCallItem[]): Promise<void> {
    const paths = new Set<string>();
    for (const c of calls) {
      if (typeof c.args.path === "string" && c.args.path) {
        paths.add(normalizePath(c.args.path));
      }
      if (Array.isArray(c.args.files)) {
        for (const f of c.args.files as Array<{ path?: unknown }>) {
          if (typeof f?.path === "string" && f.path) paths.add(normalizePath(f.path));
        }
      }
      if (Array.isArray(c.args.items)) {
        for (const item of c.args.items as Array<{ path?: unknown }>) {
          if (typeof item?.path === "string" && item.path) paths.add(normalizePath(item.path));
        }
      }
    }

    if (paths.size === 0) return;

    const snapshots = await Promise.all(
      Array.from(paths).map(async (path): Promise<FileSnapshot> => {
        const file = app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
          return { path, existed: true, previousContent: await app.vault.read(file) };
        }
        return { path, existed: false, previousContent: "" };
      })
    );
    this.lastBatch = snapshots;
  }

  async undoLastBatch(app: App): Promise<number> {
    if (this.lastBatch.length === 0) return 0;
    const toRestore = [...this.lastBatch];
    this.lastBatch = [];

    await Promise.all(
      toRestore.map(async (snap) => {
        const file = app.vault.getAbstractFileByPath(snap.path);
        if (snap.existed) {
          if (file instanceof TFile) {
            await app.vault.modify(file, snap.previousContent);
          } else {
            await app.vault.create(snap.path, snap.previousContent);
          }
        } else if (file instanceof TFile) {
          await app.fileManager.trashFile(file);
        }
      })
    );
    return toRestore.length;
  }
}
