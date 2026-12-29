# Gemini Turbo Scribe

A token- and request-efficient AI assistant for [Obsidian](https://obsidian.md), built around **true parallel tool calling**, **multi-provider support**, **batch & diff tools**, and **automatic context compaction**.

## Why Gemini Turbo Scribe?

- **True Parallel Tool Execution**:
  - Independent read-only tools, folder creations, moves, deletes (`manage_files`), batch writes (`write_files`), batch diffs (`edit_files`), batch appends (`append_contents`), and batch frontmatter updates (`update_frontmatters`) execute concurrently via `Promise.all` (while same-path writes serialize safely).
  - `run_parallel_subtasks`: Fan out up to 12 independent summarization or extraction subtasks concurrently on your fast model (Map-Reduce), keeping raw note text out of the main conversation.
  - `get_note_connections`: Retrieve outgoing `[[WikiLinks]]` and incoming backlinks in 0ms via Obsidian's metadata cache.
- **Smart Context Compaction & Caching**:
  - Compact, cache-friendly system prompt (~300 tokens base) with modular tool profiles (`All Tools` vs. `Vault Only`).
  - Compresses stale tool outputs older than N turns into 1-line summaries without breaking `functionCall`/`functionResponse` pairing.
  - Sliding-window history budget (`maxHistoryTokens`, default `28,000`) and optional Explicit Context Caching (`cachedContents`, off by default for free-tier API keys).
  - Automatic `429` rate-limit retry with a live **40s countdown clock** in chat + Obsidian Notice.
- **Multi-Provider Support (Zero Heavy SDKs)**:
  - Switch between **Google Gemini**, **OpenAI / OpenRouter / Groq (compatible)**, **Ollama (Local)**, and **Anthropic (Claude)** in Settings.
  - API keys stored securely in **Obsidian Keychain (`SecretStorage`)**.
- **Full Feature Set**:
  - **Sidebar or Main Editor Tab**: Open the chat in the right sidebar or as a full editor tab.
  - **`@` & `/` Autocomplete**: Type `@` to attach notes, **folders**, canvases, images, PDFs, or audio; type `/` to pick Custom Prompts from `Prompts/`.
  - **Batch Undo & Savings HUD**: One-click **Undo Batch** to restore files modified in the last tool batch, plus live token, cache, parallel-saved, and compaction-savings counters.
  - **Audio Transcription & Summarization**: Transcribe `.m4a`, `.mp3`, `.wav`, `.ogg`, and `.webm` recordings into structured Markdown notes.
  - **Canvas & Templates**: Generate `.canvas` mindmaps (`create_canvas`) and inspect `Templates/` (`get_templates`).
  - **Editor Actions**: Right-click context menu for *Rewrite Selection* (with Before/After diff preview) & *Explain Selection*, *Summarize Active File to Frontmatter*, *Complete at Cursor*, and CodeMirror 6 Inline Ghost Text (`Tab` to accept).
  - **Scheduled Tasks & `AGENTS.md` Generator**: Background interval task runner + vault-wide `AGENTS.md` generator (with Google Files API support).

## Installation

### Option A: BRAT (Recommended for Beta / Auto-updates)
1. Install the **BRAT** community plugin in Obsidian.
2. Open **BRAT → Add Beta plugin**.
3. Enter `https://github.com/dadaverver2/gemini-turbo-scribe`.
4. Enable **Gemini Turbo Scribe** in **Settings → Community plugins** and add your API key in Obsidian's Keychain.

### Option B: Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/dadaverver2/gemini-turbo-scribe/releases).
2. Place them in `<your-vault>/.obsidian/plugins/gemini-turbo-scribe/`.
3. Enable **Gemini Turbo Scribe** in Obsidian Settings.

## Network & Privacy Notice
This plugin connects directly to the AI provider endpoint you configure (such as `https://generativelanguage.googleapis.com`, `https://api.openai.com`, `https://api.anthropic.com`, or your local `http://localhost:11434` Ollama server). No telemetry or third-party tracking servers are used.

## Credits & Inspiration
Inspired by [Gemini Scribe](https://github.com/allenhutchison/obsidian-gemini) by Allen Hutchison — huge shout-out for pioneering Gemini agent workflows in Obsidian! **Gemini Turbo Scribe** is a clean-room rewrite focused on parallel tool calling, multi-provider flexibility, and minimal token/request overhead.

## Development
```bash
npm install
npm run build
npm test
```
