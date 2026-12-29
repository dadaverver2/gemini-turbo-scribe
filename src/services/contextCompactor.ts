import { GeminiContent, GeminiPart } from "../types";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateContentTokens(contents: GeminiContent[]): number {
  let chars = 0;
  for (const c of contents) {
    for (const p of c.parts) {
      if (p.text) chars += p.text.length;
      if (p.functionCall) chars += JSON.stringify(p.functionCall).length;
      if (p.functionResponse) chars += JSON.stringify(p.functionResponse).length;
    }
  }
  return Math.ceil(chars / 4);
}

export interface CompactPromptOptions {
  userName: string;
  agentsMd?: string;
  agentsMdMaxChars: number;
  customInstructions?: string;
}

/**
 * Builds a concise, cache-friendly system prompt (~350-450 tokens base).
 * Static prefix is kept stable across turns so Gemini's implicit prompt cache hits.
 */
export function buildCompactSystemPrompt(opts: CompactPromptOptions): string {
  const parts: string[] = [
    `You are an efficient Obsidian AI assistant for ${opts.userName || "the user"}.`,
    `Rules for speed and minimal token/request usage:
1. PARALLELIZE ALL OPS: Emit multiple tool calls in ONE turn whenever reading, searching, editing, or writing multiple items.
2. BATCH TOOLS: Use read_files (up to 15 paths, optional heading), get_note_connections (backlinks/links), run_parallel_subtasks (fan-out map-reduce across notes on fast model), edit_files, write_files, append_contents, update_frontmatters, and manage_files.
3. SEARCH FIRST: Use search_vault (returns snippets + line numbers) or get_vault_map before reading full notes. Only read full files or specific headings you need.
4. DIFF EDITS: Use edit_file / edit_files (targeted search-and-replace) for existing notes instead of rewriting whole files.
5. LINKS & STYLE: Cite vault notes with [[WikiLinks]]. Match the user's language.`
  ];

  if (opts.agentsMd && opts.agentsMd.trim().length > 0) {
    const trimmed = opts.agentsMd.trim();
    const capped =
      trimmed.length > opts.agentsMdMaxChars
        ? trimmed.slice(0, opts.agentsMdMaxChars) + "\n...[AGENTS.md truncated for token efficiency]"
        : trimmed;
    parts.push(`Vault Context (AGENTS.md):\n${capped}`);
  }

  if (opts.customInstructions && opts.customInstructions.trim().length > 0) {
    parts.push(`Active Custom Prompt:\n${opts.customInstructions.trim()}`);
  }

  return parts.join("\n\n");
}

export interface CompactionOptions {
  maxHistoryTokens: number;
  staleToolAge: number;
  maxToolOutputChars: number;
}

/**
 * Compacts conversation history without breaking Gemini's functionCall/functionResponse pairing:
 * 1. Compresses large functionResponse payloads older than `staleToolAge` messages from the end.
 * 2. Caps any remaining huge tool response at `maxToolOutputChars`.
 * 3. Drops oldest complete interaction turns if total tokens still exceed `maxHistoryTokens`.
 */
export function compactHistory(
  contents: GeminiContent[],
  opts: CompactionOptions
): { compacted: GeminiContent[]; savedChars: number } {
  let savedChars = 0;
  const total = contents.length;
  const staleCutoff = Math.max(0, total - opts.staleToolAge * 2);

  const cloned: GeminiContent[] = contents.map((c, idx) => {
    const isStale = idx < staleCutoff;
    const newParts: GeminiPart[] = c.parts.map((p) => {
      if (!p.functionResponse) return p;

      const raw = JSON.stringify(p.functionResponse.response);
      if (isStale && raw.length > 350) {
        savedChars += raw.length - 90;
        return {
          functionResponse: {
            ...p.functionResponse,
            response: {
              compacted: true,
              summary: summarizeToolPayload(p.functionResponse.name, raw.length)
            }
          }
        };
      }

      if (raw.length > opts.maxToolOutputChars) {
        savedChars += raw.length - opts.maxToolOutputChars;
        return {
          functionResponse: {
            ...p.functionResponse,
            response: {
              truncated: true,
              originalChars: raw.length,
              preview: raw.slice(0, opts.maxToolOutputChars)
            }
          }
        };
      }
      return p;
    });

    return { role: c.role, parts: newParts };
  });

  // Step 2: Sliding window if still over budget.
  // Always keep the very first user message (goal) if possible, and drop oldest complete turns
  // (a user message + model response + any tool loop messages up to the next real user text message).
  while (cloned.length > 4 && estimateContentTokens(cloned) > opts.maxHistoryTokens) {
    // Find the first drop-safe boundary starting at index 1 (keep index 0 if it's a user text prompt)
    let dropStart = 1;
    if (cloned[0].role !== "user" || cloned[0].parts.some((p) => p.functionResponse)) {
      dropStart = 0;
    }

    let dropEnd = dropStart + 1;
    while (dropEnd < cloned.length - 2) {
      const msg = cloned[dropEnd];
      const isPlainUserTurn =
        msg.role === "user" && msg.parts.some((p) => typeof p.text === "string" && !p.functionResponse);
      if (isPlainUserTurn) break;
      dropEnd++;
    }

    if (dropEnd <= dropStart || dropEnd >= cloned.length - 1) {
      // Fallback: remove oldest pair
      const removed = cloned.splice(0, Math.min(2, cloned.length - 2));
      for (const r of removed) savedChars += JSON.stringify(r).length;
    } else {
      const removed = cloned.splice(dropStart, dropEnd - dropStart);
      for (const r of removed) savedChars += JSON.stringify(r).length;
    }
  }

  return { compacted: cloned, savedChars };
}

function summarizeToolPayload(toolName: string, originalChars: number): string {
  return `[Earlier ${toolName} output (${originalChars} chars) compacted to save tokens]`;
}
