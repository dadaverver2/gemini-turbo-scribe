# Gemini Turbo Scribe

A token- and request-efficient Gemini AI assistant for [Obsidian](https://obsidian.md), built around **true parallel tool calling**, **batch & diff tools**, and **automatic context compaction**.

## Why Gemini Turbo Scribe?

- **Parallel Tool Execution**: When Gemini emits multiple tool calls in a turn, independent read-only tools and writes to different files run concurrently (`Promise.all`), while writes to the same file path serialize safely.
- **Batch & Diff Tools**:
  - `read_files`: Read up to 15 notes in a single tool call with optional `heading` section filter, line ranges, and character caps.
  - `search_vault`: Fast local search across filenames, note contents, and tags using Obsidian's metadata cache (zero API calls).
  - `edit_file` & `edit_files`: Targeted search-and-replace diffs across one or multiple notes in parallel instead of rewriting entire files.
  - `write_files`: Create or overwrite up to 10 notes in parallel in a single call.
  - `manage_files`: Batch folder creation, moves/renames, and deletes in one call.
- **Smart Context Compaction & Caching**:
  - Compact, cache-friendly system prompt (~300 tokens base) with modular tool profiles (`All Tools` vs. `Vault Only`).
  - Automatically compresses stale tool outputs older than N turns into 1-line summaries without breaking Gemini `functionCall`/`functionResponse` pairing.
  - Sliding-window history budget (`maxHistoryTokens`, default `28,000`) and optional Explicit Context Caching (`cachedContents`, off by default for free-tier API keys).
- **Full Feature Set**:
  - Streaming Agent sidebar with live token, cache, and parallel-savings HUD, Custom Prompts selector, Session History reload (`recall_sessions`), and Multimodal attachments (images & PDFs)
  - Scheduled Tasks (background interval runner with auto-pause on repeated errors and run logs)
  - `AGENTS.md` Generator (analyzes vault structure and recent notes via Google Files API)
  - Summarize Active File to Frontmatter, Rewrite Selection, Explain Selection, Complete at Cursor, and CodeMirror 6 Inline Ghost Text (`Tab` to accept)
  - Web Search (Gemini Google Search grounding), Fetch URL, and Image Generation (`generate_image`)
  - Secure API key storage via Obsidian `SecretStorage`

## Installation

### Option A: BRAT (Recommended for Beta / Auto-updates)
1. Install the **BRAT** community plugin in Obsidian.
2. Open **BRAT → Add Beta plugin**.
3. Enter `https://github.com/dadaverver2/gemini-turbo-scribe`.
4. Enable **Gemini Turbo Scribe** in **Settings → Community plugins** and add your Gemini API key.

### Option B: Manual Installation
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [GitHub Release](https://github.com/dadaverver2/gemini-turbo-scribe/releases).
2. Place them in `<your-vault>/.obsidian/plugins/gemini-turbo-scribe/`.
3. Enable **Gemini Turbo Scribe** in Obsidian Settings.

## Network & Privacy Notice
This plugin connects directly to Google's Gemini API (`https://generativelanguage.googleapis.com`) using the API key you provide in settings. No telemetry or third-party servers are used.

## Credits & Inspiration
Inspired by [Gemini Scribe](https://github.com/allenhutchison/obsidian-gemini) by Allen Hutchison — huge shout-out for pioneering Gemini agent workflows in Obsidian! **Gemini Turbo Scribe** is a clean-room rewrite focused on parallel tool calling, batch/diff tools, and minimal token/request overhead.

## Development
```bash
npm install
npm run build
npm test
```
