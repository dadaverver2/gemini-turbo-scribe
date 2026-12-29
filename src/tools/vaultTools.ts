import { App, MarkdownView, TFile, TFolder, normalizePath } from "obsidian";
import { ToolEngine } from "./toolEngine";

export type SubtaskRunner = (prompt: string, contextText?: string) => Promise<string>;

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(escaped, "i");
}

async function ensureFolderExists(app: App, folderPath: string): Promise<void> {
  const norm = normalizePath(folderPath);
  if (!norm || norm === ".") return;
  const parts = norm.split("/");
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      try {
        await app.vault.createFolder(current);
      } catch {
        // Ignore if created concurrently by a parallel operation
        if (!app.vault.getAbstractFileByPath(current)) {
          throw new Error(`Failed to create folder: ${current}`);
        }
      }
    }
  }
}

export function extractHeadingSection(content: string, heading: string): string | null {
  const target = heading.trim().replace(/^#+\s*/, "").toLowerCase();
  if (!target) return null;
  const lines = content.split("\n");
  let startIdx = -1;
  let startLevel = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s+(.*)$/);
    if (m) {
      const level = m[1].length;
      const text = m[2].trim().toLowerCase();
      if (startIdx === -1) {
        if (text === target || text.includes(target)) {
          startIdx = i;
          startLevel = level;
        }
      } else if (level <= startLevel) {
        return lines.slice(startIdx, i).join("\n");
      }
    }
  }
  return startIdx !== -1 ? lines.slice(startIdx).join("\n") : null;
}

export function registerVaultTools(
  engine: ToolEngine,
  app: App,
  getHistoryFolder: () => string,
  runSubtask?: SubtaskRunner
): void {
  // 1. read_files (batch read up to 15 files in one tool call)
  engine.register({
    isWrite: false,
    declaration: {
      name: "read_files",
      description:
        "Read 1 to 15 vault notes in one call. Supports optional heading section filter, line range, and char cap.",
      parameters: {
        type: "OBJECT",
        properties: {
          paths: {
            type: "ARRAY",
            items: { type: "STRING" },
            description: "Vault-relative file paths (e.g. ['5GWIA/Biologie/Thema 3.md'])."
          },
          heading: {
            type: "STRING",
            description: "Optional heading text to extract only that section (saves tokens on long notes)."
          },
          start_line: { type: "INTEGER", description: "Optional 1-indexed start line." },
          end_line: { type: "INTEGER", description: "Optional 1-indexed end line." },
          max_chars_per_file: {
            type: "INTEGER",
            description: "Max chars per file (default 8000)."
          }
        },
        required: ["paths"]
      }
    },
    execute: async (args) => {
      const paths = (Array.isArray(args.paths) ? args.paths : []).slice(0, 15).map(String);
      const heading = typeof args.heading === "string" ? args.heading.trim() : "";
      const startLine = typeof args.start_line === "number" ? Math.max(1, args.start_line) : undefined;
      const endLine = typeof args.end_line === "number" ? Math.max(1, args.end_line) : undefined;
      const maxChars =
        typeof args.max_chars_per_file === "number" ? Math.max(200, args.max_chars_per_file) : 8000;

      const results = await Promise.all(
        paths.map(async (rawPath) => {
          const path = normalizePath(rawPath);
          const file = app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile)) {
            return { path, error: "File not found" };
          }
          let content = await app.vault.cachedRead(file);
          const totalLines = content.split("\n").length;
          if (heading) {
            const sec = extractHeadingSection(content, heading);
            if (sec !== null) {
              content = sec;
            }
          } else if (startLine !== undefined || endLine !== undefined) {
            const lines = content.split("\n");
            const s = (startLine ?? 1) - 1;
            const e = endLine ?? lines.length;
            content = lines.slice(s, e).join("\n");
          }
          let truncated = false;
          if (content.length > maxChars) {
            content = content.slice(0, maxChars) + `\n...[truncated at ${maxChars} chars]`;
            truncated = true;
          }
          return { path, totalLines, truncated, content };
        })
      );
      return { files: results };
    }
  });

  // 2. search_vault (unified filename + content + tag search, zero API cost)
  engine.register({
    isWrite: false,
    declaration: {
      name: "search_vault",
      description:
        "Fast local search across vault filenames, note contents, and tags. Returns compact matches + line snippets.",
      parameters: {
        type: "OBJECT",
        properties: {
          query: { type: "STRING", description: "Text or regex to search inside note bodies." },
          path_pattern: { type: "STRING", description: "Glob for file path/name (e.g. '*Biologie*')." },
          folder: { type: "STRING", description: "Restrict search to this folder." },
          tag: { type: "STRING", description: "Filter by tag (with or without #)." },
          max_results: { type: "INTEGER", description: "Max files to return (default 15)." }
        }
      }
    },
    execute: async (args) => {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const pathPattern = typeof args.path_pattern === "string" ? args.path_pattern.trim() : "";
      const folder = typeof args.folder === "string" ? normalizePath(args.folder.trim()) : "";
      const tag = typeof args.tag === "string" ? args.tag.trim().replace(/^#/, "").toLowerCase() : "";
      const maxResults = typeof args.max_results === "number" ? Math.min(40, Math.max(1, args.max_results)) : 15;

      const pathRegex = pathPattern ? globToRegex(pathPattern) : null;
      let queryRegex: RegExp | null = null;
      if (query) {
        try {
          queryRegex = new RegExp(query, "i");
        } catch {
          queryRegex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        }
      }

      let files = app.vault.getMarkdownFiles();
      if (folder) {
        const prefix = folder.endsWith("/") ? folder : `${folder}/`;
        files = files.filter((f) => f.path.startsWith(prefix) || f.path === folder);
      }
      if (pathRegex) {
        files = files.filter((f) => pathRegex.test(f.path));
      }
      if (tag) {
        files = files.filter((f) => {
          const cache = app.metadataCache.getFileCache(f);
          const inlineTags = (cache?.tags ?? []).map((t) => t.tag.replace(/^#/, "").toLowerCase());
          const fmTagsRaw = cache?.frontmatter?.tags as unknown;
          const fmTags = Array.isArray(fmTagsRaw)
            ? fmTagsRaw.map((t) => String(t).replace(/^#/, "").toLowerCase())
            : typeof fmTagsRaw === "string"
              ? fmTagsRaw.split(",").map((t) => t.trim().replace(/^#/, "").toLowerCase())
              : [];
          return inlineTags.includes(tag) || fmTags.includes(tag);
        });
      }

      const activeQueryRegex = queryRegex;
      if (!activeQueryRegex) {
        return {
          totalMatched: files.length,
          matches: files.slice(0, maxResults).map((f) => ({ path: f.path, size: f.stat.size }))
        };
      }

      const matches: Array<{ path: string; snippets: Array<{ line: number; text: string }> }> = [];
      // Parallel batch read in chunks of 25
      for (let i = 0; i < files.length && matches.length < maxResults; i += 25) {
        const chunk = files.slice(i, i + 25);
        const chunkRes = await Promise.all(
          chunk.map(async (f) => {
            const text = await app.vault.cachedRead(f);
            if (!activeQueryRegex.test(text)) return null;
            const lines = text.split("\n");
            const snippets: Array<{ line: number; text: string }> = [];
            for (let ln = 0; ln < lines.length; ln++) {
              if (activeQueryRegex.test(lines[ln])) {
                snippets.push({ line: ln + 1, text: lines[ln].slice(0, 180) });
                if (snippets.length >= 3) break;
              }
            }
            return { path: f.path, snippets };
          })
        );
        for (const r of chunkRes) {
          if (r && matches.length < maxResults) matches.push(r);
        }
      }

      return { totalReturned: matches.length, matches };
    }
  });

  // 3. get_vault_map (compact folder/file structure + optional metadata links)
  engine.register({
    isWrite: false,
    declaration: {
      name: "get_vault_map",
      description:
        "List files and subfolders in a folder (or vault root). Optionally includes [[WikiLinks]] from cache.",
      parameters: {
        type: "OBJECT",
        properties: {
          folder: { type: "STRING", description: "Folder path (omit or '' for root)." },
          depth: { type: "INTEGER", description: "Max recursion depth (default 2, max 5)." },
          include_links: { type: "BOOLEAN", description: "Include outgoing WikiLinks per note." }
        }
      }
    },
    execute: async (args) => {
      const folderPath = typeof args.folder === "string" ? normalizePath(args.folder.trim()) : "";
      const maxDepth = typeof args.depth === "number" ? Math.min(5, Math.max(1, args.depth)) : 2;
      const includeLinks = Boolean(args.include_links);

      const root = folderPath ? app.vault.getAbstractFileByPath(folderPath) : app.vault.getRoot();
      if (!(root instanceof TFolder)) {
        throw new Error(`Folder not found: ${folderPath}`);
      }

      const entries: Array<{ path: string; type: "folder" | "file"; links?: string[] }> = [];
      const walk = (dir: TFolder, currentDepth: number) => {
        for (const child of dir.children) {
          if (entries.length >= 250) return;
          if (child instanceof TFolder) {
            entries.push({ path: child.path, type: "folder" });
            if (currentDepth < maxDepth) {
              walk(child, currentDepth + 1);
            }
          } else if (child instanceof TFile) {
            const item: { path: string; type: "file"; links?: string[] } = {
              path: child.path,
              type: "file"
            };
            if (includeLinks && child.extension === "md") {
              const cache = app.metadataCache.getFileCache(child);
              const links = (cache?.links ?? []).map((l) => l.link);
              if (links.length > 0) item.links = Array.from(new Set(links)).slice(0, 15);
            }
            entries.push(item);
          }
        }
      };
      walk(root, 1);
      return { folder: folderPath || "/", count: entries.length, entries };
    }
  });

  // 4. edit_file (targeted search & replace — huge output-token saver!)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => (typeof args.path === "string" ? [normalizePath(args.path)] : []),
    declaration: {
      name: "edit_file",
      description:
        "Apply targeted search-and-replace edits to an existing note. Much cheaper than write_file for partial updates.",
      parameters: {
        type: "OBJECT",
        properties: {
          path: { type: "STRING", description: "Path to the note." },
          edits: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                target: { type: "STRING", description: "Exact existing text to replace." },
                replacement: { type: "STRING", description: "New text." }
              },
              required: ["target", "replacement"]
            }
          }
        },
        required: ["path", "edits"]
      }
    },
    execute: async (args) => {
      const path = normalizePath(String(args.path ?? ""));
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error(`File not found: ${path}`);
      const edits = Array.isArray(args.edits)
        ? (args.edits as Array<{ target?: unknown; replacement?: unknown }>)
        : [];
      if (edits.length === 0) throw new Error("edits array is empty");

      let content = await app.vault.read(file);
      let applied = 0;
      for (const e of edits) {
        const target = typeof e.target === "string" ? e.target : "";
        const replacement = typeof e.replacement === "string" ? e.replacement : "";
        if (!target || !content.includes(target)) {
          throw new Error(`Target text not found in ${path}: ${target.slice(0, 60)}`);
        }
        content = content.replace(target, replacement);
        applied++;
      }
      await app.vault.modify(file, content);
      return { path, appliedEdits: applied };
    }
  });

  // 5. write_file
  engine.register({
    isWrite: true,
    getLockKeys: (args) => (typeof args.path === "string" ? [normalizePath(args.path)] : []),
    declaration: {
      name: "write_file",
      description: "Create a new note or overwrite an existing note.",
      parameters: {
        type: "OBJECT",
        properties: {
          path: { type: "STRING", description: "Vault-relative file path." },
          content: { type: "STRING", description: "Full markdown content." },
          overwrite: { type: "BOOLEAN", description: "Allow overwriting existing file (default true)." }
        },
        required: ["path", "content"]
      }
    },
    execute: async (args) => {
      const path = normalizePath(String(args.path ?? ""));
      const content = String(args.content ?? "");
      const overwrite = args.overwrite !== false;
      const existing = app.vault.getAbstractFileByPath(path);

      if (existing instanceof TFile) {
        if (!overwrite) throw new Error(`File already exists: ${path}`);
        await app.vault.modify(existing, content);
        return { path, action: "updated", chars: content.length };
      }

      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (parent) await ensureFolderExists(app, parent);
      await app.vault.create(path, content);
      return { path, action: "created", chars: content.length };
    }
  });

  // 6. append_content
  engine.register({
    isWrite: true,
    getLockKeys: (args) => (typeof args.path === "string" ? [normalizePath(args.path)] : []),
    declaration: {
      name: "append_content",
      description: "Append content to the end of a note (or under a specific markdown heading).",
      parameters: {
        type: "OBJECT",
        properties: {
          path: { type: "STRING", description: "Path to the note." },
          content: { type: "STRING", description: "Markdown text to append." },
          heading: { type: "STRING", description: "Optional heading text to insert under." }
        },
        required: ["path", "content"]
      }
    },
    execute: async (args) => {
      const path = normalizePath(String(args.path ?? ""));
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error(`File not found: ${path}`);
      const addition = String(args.content ?? "");
      const heading = typeof args.heading === "string" ? args.heading.trim() : "";

      const current = await app.vault.read(file);
      let updated: string;
      if (!heading) {
        updated = current.endsWith("\n") ? `${current}${addition}` : `${current}\n${addition}`;
      } else {
        const lines = current.split("\n");
        const idx = lines.findIndex((l) => l.trim().replace(/^#+\s*/, "") === heading.replace(/^#+\s*/, ""));
        if (idx === -1) {
          updated = `${current}\n\n## ${heading}\n${addition}`;
        } else {
          lines.splice(idx + 1, 0, addition);
          updated = lines.join("\n");
        }
      }
      await app.vault.modify(file, updated);
      return { path, appendedChars: addition.length };
    }
  });

  // 7. manage_files (batch create_folder, move, delete in ONE call)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => {
      const ops = Array.isArray(args.operations)
        ? (args.operations as Array<{ path?: unknown; new_path?: unknown }>)
        : [];
      const keys: string[] = [];
      for (const op of ops) {
        if (typeof op.path === "string" && op.path) keys.push(normalizePath(op.path));
        if (typeof op.new_path === "string" && op.new_path) keys.push(normalizePath(op.new_path));
      }
      return keys;
    },
    declaration: {
      name: "manage_files",
      description: "Batch create_folder, move/rename, or delete files/folders in parallel in one call.",
      parameters: {
        type: "OBJECT",
        properties: {
          operations: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                action: { type: "STRING", enum: ["create_folder", "move", "delete"] },
                path: { type: "STRING" },
                new_path: { type: "STRING", description: "Required for move." }
              },
              required: ["action", "path"]
            }
          }
        },
        required: ["operations"]
      }
    },
    execute: async (args) => {
      const ops = Array.isArray(args.operations)
        ? (args.operations as Array<{ action?: unknown; path?: unknown; new_path?: unknown }>)
        : [];

      const runOp = async (op: { action?: unknown; path?: unknown; new_path?: unknown }) => {
        const action = typeof op.action === "string" ? op.action : "";
        const path = normalizePath(typeof op.path === "string" ? op.path : "");
        try {
          if (action === "create_folder") {
            await ensureFolderExists(app, path);
            return { action, path, ok: true };
          }
          if (action === "move") {
            const target = app.vault.getAbstractFileByPath(path);
            if (!target) throw new Error(`Not found: ${path}`);
            const newPath = normalizePath(typeof op.new_path === "string" ? op.new_path : "");
            const parent = newPath.includes("/") ? newPath.slice(0, newPath.lastIndexOf("/")) : "";
            if (parent) await ensureFolderExists(app, parent);
            await app.fileManager.renameFile(target, newPath);
            return { action, path, new_path: newPath, ok: true };
          }
          if (action === "delete") {
            const target = app.vault.getAbstractFileByPath(path);
            if (!target) throw new Error(`Not found: ${path}`);
            await app.fileManager.trashFile(target);
            return { action, path, ok: true };
          }
          return { action, path, ok: false, error: "Unknown action" };
        } catch (err) {
          return {
            action,
            path,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          };
        }
      };

      // Phase 1: create all folders in parallel first; Phase 2: run moves & deletes in parallel
      const folderOps = ops.filter((o) => o.action === "create_folder");
      const otherOps = ops.filter((o) => o.action !== "create_folder");

      const folderResults = await Promise.all(folderOps.map(runOp));
      const otherResults = await Promise.all(otherOps.map(runOp));
      return { results: [...folderResults, ...otherResults] };
    }
  });

  // 8. update_frontmatter
  engine.register({
    isWrite: true,
    getLockKeys: (args) => (typeof args.path === "string" ? [normalizePath(args.path)] : []),
    declaration: {
      name: "update_frontmatter",
      description: "Update or remove YAML frontmatter keys in a note.",
      parameters: {
        type: "OBJECT",
        properties: {
          path: { type: "STRING" },
          updates: { type: "OBJECT", description: "Key-value pairs to set." },
          remove: { type: "ARRAY", items: { type: "STRING" }, description: "Keys to delete." }
        },
        required: ["path"]
      }
    },
    execute: async (args) => {
      const path = normalizePath(String(args.path ?? ""));
      const file = app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) throw new Error(`File not found: ${path}`);
      const updates = (args.updates as Record<string, unknown>) ?? {};
      const remove = Array.isArray(args.remove) ? args.remove.map(String) : [];

      await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(updates)) {
          fm[k] = v;
        }
        for (const k of remove) {
          delete fm[k];
        }
      });
      return { path, updatedKeys: Object.keys(updates), removedKeys: remove };
    }
  });

  // 9. get_workspace_state
  engine.register({
    isWrite: false,
    declaration: {
      name: "get_workspace_state",
      description: "Get currently active note path, selected text, and open tabs.",
      parameters: { type: "OBJECT", properties: {} }
    },
    execute: async () => {
      const activeFile = app.workspace.getActiveFile();
      const view = app.workspace.getActiveViewOfType(MarkdownView);
      const selection = view?.editor?.getSelection() || "";
      const openFiles: string[] = [];
      app.workspace.iterateAllLeaves((leaf) => {
        const viewWithFile = leaf.view as { file?: unknown };
        if (viewWithFile.file instanceof TFile && !openFiles.includes(viewWithFile.file.path)) {
          openFiles.push(viewWithFile.file.path);
        }
      });
      return {
        activeFile: activeFile?.path ?? null,
        selection: selection ? selection.slice(0, 2000) : null,
        openFiles: openFiles.slice(0, 15)
      };
    }
  });

  // 10. memory (read/update persistent vault memory)
  engine.register({
    isWrite: false,
    getLockKeys: () => ["__memory__"],
    declaration: {
      name: "memory",
      description: "Read or update persistent user/vault memory stored in memory.md.",
      parameters: {
        type: "OBJECT",
        properties: {
          action: { type: "STRING", enum: ["read", "update"] },
          content: { type: "STRING", description: "New memory content when action='update'." }
        },
        required: ["action"]
      }
    },
    execute: async (args) => {
      const folder = normalizePath(getHistoryFolder() || "gemini-turbo-scribe");
      const memPath = normalizePath(`${folder}/memory.md`);
      const action = String(args.action ?? "read");

      if (action === "read") {
        const f = app.vault.getAbstractFileByPath(memPath);
        if (!(f instanceof TFile)) return { exists: false, content: "" };
        return { exists: true, content: await app.vault.cachedRead(f) };
      }

      const content = String(args.content ?? "");
      await ensureFolderExists(app, folder);
      const existing = app.vault.getAbstractFileByPath(memPath);
      if (existing instanceof TFile) {
        await app.vault.modify(existing, content);
      } else {
        await app.vault.create(memPath, content);
      }
      return { updated: true, path: memPath };
    }
  });

  // 10b. write_files (batch parallel create/overwrite up to 10 files)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => {
      const files = Array.isArray(args.files) ? (args.files as Array<{ path?: unknown }>) : [];
      return files.map((f) => (typeof f.path === "string" ? normalizePath(f.path) : "")).filter(Boolean);
    },
    declaration: {
      name: "write_files",
      description: "Create or overwrite up to 10 notes in parallel in a single call.",
      parameters: {
        type: "OBJECT",
        properties: {
          files: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                path: { type: "STRING" },
                content: { type: "STRING" }
              },
              required: ["path", "content"]
            }
          }
        },
        required: ["files"]
      }
    },
    execute: async (args) => {
      const files = (Array.isArray(args.files) ? (args.files as Array<{ path?: unknown; content?: unknown }>) : []).slice(0, 10);
      const results = await Promise.all(
        files.map(async (item) => {
          const path = normalizePath(typeof item.path === "string" ? item.path : "");
          const content = typeof item.content === "string" ? item.content : "";
          if (!path) return { path, ok: false, error: "Empty path" };
          const existing = app.vault.getAbstractFileByPath(path);
          if (existing instanceof TFile) {
            await app.vault.modify(existing, content);
            return { path, action: "updated", ok: true };
          }
          const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          if (parent) await ensureFolderExists(app, parent);
          await app.vault.create(path, content);
          return { path, action: "created", ok: true };
        })
      );
      return { results };
    }
  });

  // 10c. edit_files (batch parallel diff edits across multiple notes)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => {
      const items = Array.isArray(args.files) ? (args.files as Array<{ path?: unknown }>) : [];
      return items.map((f) => (typeof f.path === "string" ? normalizePath(f.path) : "")).filter(Boolean);
    },
    declaration: {
      name: "edit_files",
      description: "Apply targeted search-and-replace diffs across multiple notes in parallel.",
      parameters: {
        type: "OBJECT",
        properties: {
          files: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                path: { type: "STRING" },
                edits: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: {
                      target: { type: "STRING" },
                      replacement: { type: "STRING" }
                    },
                    required: ["target", "replacement"]
                  }
                }
              },
              required: ["path", "edits"]
            }
          }
        },
        required: ["files"]
      }
    },
    execute: async (args) => {
      const items = (Array.isArray(args.files)
        ? (args.files as Array<{ path?: unknown; edits?: Array<{ target?: unknown; replacement?: unknown }> }>)
        : []
      ).slice(0, 15);
      const results = await Promise.all(
        items.map(async (item) => {
          const path = normalizePath(typeof item.path === "string" ? item.path : "");
          const file = app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile)) return { path, ok: false, error: "File not found" };
          let content = await app.vault.read(file);
          let applied = 0;
          for (const e of item.edits ?? []) {
            const target = typeof e.target === "string" ? e.target : "";
            const replacement = typeof e.replacement === "string" ? e.replacement : "";
            if (!target || !content.includes(target)) {
              return { path, ok: false, error: `Target not found: ${target.slice(0, 50)}` };
            }
            content = content.replace(target, replacement);
            applied++;
          }
          await app.vault.modify(file, content);
          return { path, ok: true, appliedEdits: applied };
        })
      );
      return { results };
    }
  });

  // 10d. recall_sessions (search past Agent Sessions locally)
  engine.register({
    isWrite: false,
    declaration: {
      name: "recall_sessions",
      description: "Search past agent sessions by keyword to recall prior decisions or discussions.",
      parameters: {
        type: "OBJECT",
        properties: {
          query: { type: "STRING", description: "Keyword or topic to search in past sessions." },
          limit: { type: "INTEGER", description: "Max sessions to return (default 5)." }
        },
        required: ["query"]
      }
    },
    execute: async (args) => {
      const query = (typeof args.query === "string" ? args.query : "").trim().toLowerCase();
      const limit = typeof args.limit === "number" ? Math.min(15, Math.max(1, args.limit)) : 5;
      const folders = [
        normalizePath(`${getHistoryFolder() || "gemini-turbo-scribe"}/Agent-Sessions`),
        "gemini-scribe/Agent-Sessions"
      ];
      const files: TFile[] = [];
      for (const fp of folders) {
        const folder = app.vault.getAbstractFileByPath(fp);
        if (folder instanceof TFolder) {
          for (const ch of folder.children) {
            if (ch instanceof TFile && ch.extension === "md") files.push(ch);
          }
        }
      }
      files.sort((a, b) => b.stat.mtime - a.stat.mtime);

      const hits: Array<{ path: string; title: string; snippet: string }> = [];
      for (let i = 0; i < files.length && hits.length < limit; i += 15) {
        const batch = files.slice(i, i + 15);
        const res = await Promise.all(
          batch.map(async (f) => {
            const text = await app.vault.cachedRead(f);
            const idx = text.toLowerCase().indexOf(query);
            if (idx === -1 && !f.basename.toLowerCase().includes(query)) return null;
            const start = Math.max(0, idx - 80);
            const snippet = idx !== -1 ? text.slice(start, start + 260).replace(/\s+/g, " ") : text.slice(0, 220);
            return { path: f.path, title: f.basename, snippet };
          })
        );
        for (const h of res) {
          if (h && hits.length < limit) hits.push(h);
        }
      }
      return { matches: hits };
    }
  });

  // 10e. append_contents (batch parallel append across multiple notes)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => {
      const items = Array.isArray(args.items) ? (args.items as Array<{ path?: unknown }>) : [];
      return items.map((i) => (typeof i.path === "string" ? normalizePath(i.path) : "")).filter(Boolean);
    },
    declaration: {
      name: "append_contents",
      description: "Append content to up to 10 notes in parallel in a single call.",
      parameters: {
        type: "OBJECT",
        properties: {
          items: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                path: { type: "STRING" },
                content: { type: "STRING" },
                heading: { type: "STRING" }
              },
              required: ["path", "content"]
            }
          }
        },
        required: ["items"]
      }
    },
    execute: async (args) => {
      const items = (Array.isArray(args.items)
        ? (args.items as Array<{ path?: unknown; content?: unknown; heading?: unknown }>)
        : []
      ).slice(0, 10);
      const results = await Promise.all(
        items.map(async (item) => {
          const path = normalizePath(typeof item.path === "string" ? item.path : "");
          const file = app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile)) return { path, ok: false, error: "File not found" };
          const addition = typeof item.content === "string" ? item.content : "";
          const heading = typeof item.heading === "string" ? item.heading.trim() : "";
          const current = await app.vault.read(file);
          let updated: string;
          if (!heading) {
            updated = current.endsWith("\n") ? `${current}${addition}` : `${current}\n${addition}`;
          } else {
            const lines = current.split("\n");
            const idx = lines.findIndex((l) => l.trim().replace(/^#+\s*/, "") === heading.replace(/^#+\s*/, ""));
            updated = idx === -1 ? `${current}\n\n## ${heading}\n${addition}` : (lines.splice(idx + 1, 0, addition), lines.join("\n"));
          }
          await app.vault.modify(file, updated);
          return { path, ok: true, appendedChars: addition.length };
        })
      );
      return { results };
    }
  });

  // 10f. update_frontmatters (batch parallel frontmatter updates across multiple notes)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => {
      const items = Array.isArray(args.items) ? (args.items as Array<{ path?: unknown }>) : [];
      return items.map((i) => (typeof i.path === "string" ? normalizePath(i.path) : "")).filter(Boolean);
    },
    declaration: {
      name: "update_frontmatters",
      description: "Update or remove YAML frontmatter keys across up to 15 notes in parallel.",
      parameters: {
        type: "OBJECT",
        properties: {
          items: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                path: { type: "STRING" },
                updates: { type: "OBJECT" },
                remove: { type: "ARRAY", items: { type: "STRING" } }
              },
              required: ["path"]
            }
          }
        },
        required: ["items"]
      }
    },
    execute: async (args) => {
      const items = (Array.isArray(args.items)
        ? (args.items as Array<{ path?: unknown; updates?: Record<string, unknown>; remove?: unknown[] }>)
        : []
      ).slice(0, 15);
      const results = await Promise.all(
        items.map(async (item) => {
          const path = normalizePath(typeof item.path === "string" ? item.path : "");
          const file = app.vault.getAbstractFileByPath(path);
          if (!(file instanceof TFile)) return { path, ok: false, error: "File not found" };
          const updates = item.updates ?? {};
          const remove = Array.isArray(item.remove) ? item.remove.map(String) : [];
          await app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(updates)) fm[k] = v;
            for (const k of remove) delete fm[k];
          });
          return { path, ok: true, updatedKeys: Object.keys(updates) };
        })
      );
      return { results };
    }
  });

  // 10g. get_note_connections (outgoing WikiLinks + incoming backlinks in 0ms)
  engine.register({
    isWrite: false,
    declaration: {
      name: "get_note_connections",
      description:
        "Get outgoing [[WikiLinks]] and incoming backlinks for up to 10 notes using Obsidian's link graph.",
      parameters: {
        type: "OBJECT",
        properties: {
          paths: {
            type: "ARRAY",
            items: { type: "STRING" },
            description: "Vault-relative note paths."
          }
        },
        required: ["paths"]
      }
    },
    execute: async (args) => {
      const paths = (Array.isArray(args.paths) ? args.paths : []).slice(0, 10).map((p) => normalizePath(String(p)));
      const resolved = app.metadataCache.resolvedLinks;
      const connections = paths.map((path) => {
        const outgoing = Object.keys(resolved[path] ?? {});
        const backlinks: string[] = [];
        for (const [source, targets] of Object.entries(resolved)) {
          if (targets[path]) backlinks.push(source);
        }
        return { path, outgoing, backlinks };
      });
      return { connections };
    }
  });

  // 10h. run_parallel_subtasks (Map-Reduce: run up to 12 independent subtasks concurrently on fast model)
  if (runSubtask) {
    engine.register({
      isWrite: false,
      declaration: {
        name: "run_parallel_subtasks",
        description:
          "Run up to 12 independent summarization/extraction/check subtasks concurrently on the fast model, optionally grounding each with a vault note.",
        parameters: {
          type: "OBJECT",
          properties: {
            tasks: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  id: { type: "STRING" },
                  prompt: { type: "STRING" },
                  note_path: { type: "STRING", description: "Optional note path to inject for this subtask." }
                },
                required: ["id", "prompt"]
              }
            }
          },
          required: ["tasks"]
        }
      },
      execute: async (args) => {
        const tasks = (Array.isArray(args.tasks)
          ? (args.tasks as Array<{ id?: unknown; prompt?: unknown; note_path?: unknown }>)
          : []
        ).slice(0, 12);

        const results = await Promise.all(
          tasks.map(async (t) => {
            const id = typeof t.id === "string" ? t.id : "task";
            const prompt = typeof t.prompt === "string" ? t.prompt : "";
            const notePath = typeof t.note_path === "string" && t.note_path ? normalizePath(t.note_path) : "";
            let contextText: string | undefined;
            if (notePath) {
              const file = app.vault.getAbstractFileByPath(notePath);
              if (file instanceof TFile) {
                const raw = await app.vault.cachedRead(file);
                contextText = raw.length > 10000 ? raw.slice(0, 10000) + "\n...[truncated]" : raw;
              }
            }
            const output = await runSubtask(prompt, contextText);
            return { id, note_path: notePath || undefined, output };
          })
        );
        return { results };
      }
    });
  }

  // 10i. get_templates (discover Templates/ folder notes and structure)
  engine.register({
    isWrite: false,
    declaration: {
      name: "get_templates",
      description:
        "List note templates from the vault's Templates/ folder, optionally returning their contents.",
      parameters: {
        type: "OBJECT",
        properties: {
          folder: { type: "STRING", description: "Template folder path (default 'Templates')." },
          include_content: { type: "BOOLEAN", description: "Include template markdown content (default true)." }
        }
      }
    },
    execute: async (args) => {
      const folderPath = normalizePath(
        typeof args.folder === "string" && args.folder.trim() ? args.folder.trim() : "Templates"
      );
      const includeContent = args.include_content !== false;
      const folder = app.vault.getAbstractFileByPath(folderPath);
      if (!(folder instanceof TFolder)) {
        return { folder: folderPath, templates: [], note: "Template folder not found" };
      }
      const files: TFile[] = [];
      const walk = (dir: TFolder) => {
        for (const ch of dir.children) {
          if (ch instanceof TFile && ch.extension === "md") files.push(ch);
          else if (ch instanceof TFolder) walk(ch);
        }
      };
      walk(folder);

      const templates = await Promise.all(
        files.slice(0, 15).map(async (f) => ({
          name: f.basename,
          path: f.path,
          ...(includeContent ? { content: (await app.vault.cachedRead(f)).slice(0, 4000) } : {})
        }))
      );
      return { folder: folderPath, templates };
    }
  });

  // 10j. create_canvas (create an Obsidian .canvas mindmap/board)
  engine.register({
    isWrite: true,
    getLockKeys: (args) => (typeof args.path === "string" ? [normalizePath(args.path)] : []),
    declaration: {
      name: "create_canvas",
      description:
        "Create an Obsidian .canvas file with text/file nodes and edges for mindmaps or study boards.",
      parameters: {
        type: "OBJECT",
        properties: {
          path: { type: "STRING", description: "Vault path ending in .canvas" },
          nodes: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "STRING" },
                type: { type: "STRING", enum: ["text", "file"] },
                text: { type: "STRING", description: "Markdown text for type='text'." },
                file: { type: "STRING", description: "Note path for type='file'." },
                color: { type: "STRING", description: "Optional Obsidian color '1'-'6'." }
              },
              required: ["id", "type"]
            }
          },
          edges: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                id: { type: "STRING" },
                fromNode: { type: "STRING" },
                toNode: { type: "STRING" },
                label: { type: "STRING" }
              },
              required: ["fromNode", "toNode"]
            }
          }
        },
        required: ["path", "nodes"]
      }
    },
    execute: async (args) => {
      let path = normalizePath(String(args.path ?? "Canvas.canvas"));
      if (!path.endsWith(".canvas")) path += ".canvas";

      const rawNodes = Array.isArray(args.nodes)
        ? (args.nodes as Array<{ id?: string; type?: string; text?: string; file?: string; color?: string }>)
        : [];
      const rawEdges = Array.isArray(args.edges)
        ? (args.edges as Array<{ id?: string; fromNode?: string; toNode?: string; label?: string }>)
        : [];

      const cols = 3;
      const nodes = rawNodes.map((n, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        return {
          id: String(n.id || `node_${idx}`),
          type: n.type === "file" ? "file" : "text",
          ...(n.type === "file" ? { file: normalizePath(String(n.file ?? "")) } : { text: String(n.text ?? "") }),
          ...(n.color ? { color: String(n.color) } : {}),
          x: col * 340,
          y: row * 240,
          width: 300,
          height: 180
        };
      });

      const edges = rawEdges.map((e, idx) => ({
        id: String(e.id || `edge_${idx}`),
        fromNode: String(e.fromNode ?? ""),
        toNode: String(e.toNode ?? ""),
        ...(e.label ? { label: String(e.label) } : {})
      }));

      const jsonStr = JSON.stringify({ nodes, edges }, null, 2);
      const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
      if (parent) await ensureFolderExists(app, parent);
      const existing = app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) {
        await app.vault.modify(existing, jsonStr);
      } else {
        await app.vault.create(path, jsonStr);
      }
      return { path, nodes: nodes.length, edges: edges.length };
    }
  });
}
