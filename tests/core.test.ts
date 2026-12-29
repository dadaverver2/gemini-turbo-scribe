import { describe, expect, it } from "vitest";
import { computeNextRun, isTaskDue } from "../src/services/schedulerHelpers";
import { isRetryableError, withCooldownRetry } from "../src/services/retry";
import { ToolEngine } from "../src/tools/toolEngine";
import {
  buildCompactSystemPrompt,
  compactHistory,
  estimateContentTokens,
  estimateTokens
} from "../src/services/contextCompactor";
import { GeminiContent } from "../src/types";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("ToolEngine parallel execution", () => {
  it("runs independent read-only tools concurrently", async () => {
    const engine = new ToolEngine();
    engine.register({
      isWrite: false,
      declaration: {
        name: "slow_read",
        description: "test",
        parameters: { type: "OBJECT", properties: { id: { type: "STRING" } } }
      },
      execute: async (args) => {
        await sleep(45);
        return { id: args.id };
      }
    });

    const start = Date.now();
    const results = await engine.executeBatch(
      [
        { name: "slow_read", args: { id: "1" } },
        { name: "slow_read", args: { id: "2" } },
        { name: "slow_read", args: { id: "3" } },
        { name: "slow_read", args: { id: "4" } },
        { name: "slow_read", args: { id: "5" } }
      ],
      { concurrency: 8 }
    );
    const elapsed = Date.now() - start;

    expect(results).toHaveLength(5);
    expect(results.every((r) => r.success)).toBe(true);
    // Sequential would be >= 225ms; parallel should be well under 150ms
    expect(elapsed).toBeLessThan(150);
  });

  it("serializes writes to the same path while parallelizing different paths", async () => {
    const engine = new ToolEngine();
    const order: string[] = [];

    engine.register({
      isWrite: true,
      getLockKeys: (args) => [String(args.path)],
      declaration: {
        name: "write_note",
        description: "test",
        parameters: { type: "OBJECT", properties: { path: { type: "STRING" }, step: { type: "STRING" } } }
      },
      execute: async (args) => {
        const delay = args.step === "first" ? 35 : 5;
        await sleep(delay);
        order.push(`${args.path}:${args.step}`);
        return { ok: true };
      }
    });

    const results = await engine.executeBatch([
      { name: "write_note", args: { path: "a.md", step: "first" } },
      { name: "write_note", args: { path: "a.md", step: "second" } },
      { name: "write_note", args: { path: "b.md", step: "other" } }
    ]);

    expect(results.every((r) => r.success)).toBe(true);
    const idxFirst = order.indexOf("a.md:first");
    const idxSecond = order.indexOf("a.md:second");
    expect(idxFirst).toBeLessThan(idxSecond);
  });

  it("asks confirmation once per batch and blocks writes if declined", async () => {
    const engine = new ToolEngine();
    let promptCount = 0;

    engine.register({
      isWrite: true,
      getLockKeys: (args) => [String(args.path)],
      declaration: {
        name: "write_note",
        description: "test",
        parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } }
      },
      execute: async () => ({ ok: true })
    });

    const results = await engine.executeBatch(
      [
        { name: "write_note", args: { path: "1.md" } },
        { name: "write_note", args: { path: "2.md" } }
      ],
      {
        confirmWrites: async (writes) => {
          promptCount++;
          expect(writes).toHaveLength(2);
          return false;
        }
      }
    );

    expect(promptCount).toBe(1);
    expect(results.every((r) => !r.success)).toBe(true);
  });
});

describe("ContextCompactor token efficiency", () => {
  it("keeps base system prompt under 300 tokens", () => {
    const prompt = buildCompactSystemPrompt({
      userName: "Dauwe",
      agentsMdMaxChars: 2500
    });
    expect(estimateTokens(prompt)).toBeLessThan(300);
  });

  it("compresses stale tool outputs while preserving recent turns", () => {
    const bigPayload = "x".repeat(4000);
    const history: GeminiContent[] = [
      { role: "user", parts: [{ text: "Start goal" }] },
      { role: "model", parts: [{ functionCall: { name: "read_files", args: { paths: ["a.md"] } } }] },
      {
        role: "user",
        parts: [{ functionResponse: { name: "read_files", response: { content: bigPayload } } }]
      },
      { role: "model", parts: [{ text: "Processed a.md" }] },
      { role: "user", parts: [{ text: "Next question" }] },
      { role: "model", parts: [{ functionCall: { name: "read_files", args: { paths: ["b.md"] } } }] },
      {
        role: "user",
        parts: [{ functionResponse: { name: "read_files", response: { content: bigPayload } } }]
      },
      { role: "model", parts: [{ text: "Processed b.md" }] }
    ];

    const { compacted, savedChars } = compactHistory(history, {
      maxHistoryTokens: 50000,
      staleToolAge: 2,
      maxToolOutputChars: 10000
    });

    expect(savedChars).toBeGreaterThan(3000);
    // Older tool response (index 2) was compacted
    expect(compacted[2].parts[0].functionResponse?.response).toHaveProperty("compacted", true);
    // Recent tool response (index 6) is still intact
    expect(compacted[6].parts[0].functionResponse?.response).toHaveProperty("content", bigPayload);
  });

  it("slides window when total tokens exceed maxHistoryTokens", () => {
    const history: GeminiContent[] = [
      { role: "user", parts: [{ text: "Original goal" }] },
      { role: "model", parts: [{ text: "A".repeat(2000) }] },
      { role: "user", parts: [{ text: "Follow up 1" }] },
      { role: "model", parts: [{ text: "B".repeat(2000) }] },
      { role: "user", parts: [{ text: "Latest question" }] },
      { role: "model", parts: [{ text: "Latest answer" }] }
    ];

    const { compacted } = compactHistory(history, {
      maxHistoryTokens: 600,
      staleToolAge: 2,
      maxToolOutputChars: 5000
    });

    expect(estimateContentTokens(compacted)).toBeLessThanOrEqual(700);
    expect(compacted[0].parts[0].text).toBe("Original goal");
    expect(compacted[compacted.length - 1].parts[0].text).toBe("Latest answer");
  });
});

describe("SchedulerService helpers", () => {
  it("computes next run time with minimum 1 minute interval", () => {
    const base = 1_000_000;
    expect(computeNextRun(base, 60)).toBe(base + 3_600_000);
    expect(computeNextRun(base, 0)).toBe(base + 60_000);
  });

  it("detects due vs disabled or future tasks", () => {
    const now = 10_000_000;
    expect(
      isTaskDue({ id: "1", name: "t", prompt: "p", intervalMinutes: 60, enabled: false }, now)
    ).toBe(false);
    expect(
      isTaskDue({ id: "2", name: "t", prompt: "p", intervalMinutes: 60, enabled: true }, now)
    ).toBe(true);
    expect(
      isTaskDue(
        { id: "3", name: "t", prompt: "p", intervalMinutes: 60, enabled: true, nextRunAt: now + 1000 },
        now
      )
    ).toBe(false);
    expect(
      isTaskDue(
        { id: "4", name: "t", prompt: "p", intervalMinutes: 60, enabled: true, nextRunAt: now - 1 },
        now
      )
    ).toBe(true);
  });
});

describe("ToolEngine modular profiles", () => {
  it("filters web_media tools in vault_only profile", () => {
    const engine = new ToolEngine();
    engine.register({
      isWrite: false,
      group: "vault",
      declaration: { name: "read_files", description: "r", parameters: { type: "OBJECT", properties: {} } },
      execute: async () => ({})
    });
    engine.register({
      isWrite: false,
      group: "web_media",
      declaration: { name: "web_search", description: "w", parameters: { type: "OBJECT", properties: {} } },
      execute: async () => ({})
    });

    expect(engine.getDeclarations("all").map((d) => d.name)).toEqual(["read_files", "web_search"]);
    expect(engine.getDeclarations("vault_only").map((d) => d.name)).toEqual(["read_files"]);
  });
});

describe("Cooldown retry helper", () => {
  it("detects 429 rate limits and notifies caller during cooldown", async () => {
    expect(isRetryableError(new Error("Gemini API error (429): quota exceeded")).retryable).toBe(true);
    expect(isRetryableError(new Error("Invalid API key (401)")).retryable).toBe(false);

    let calls = 0;
    let notifiedWait = 0;
    const ticks: number[] = [];
    const res = await withCooldownRetry(
      async () => {
        calls++;
        if (calls === 1) throw new Error("429 rate limit");
        return "ok";
      },
      {
        cooldownSeconds: 1,
        maxRetries: 1,
        onWaiting: (info) => {
          notifiedWait = info.waitSeconds;
        },
        onCountdown: (info) => {
          ticks.push(info.remainingSeconds);
        }
      }
    );
    expect(res).toBe("ok");
    expect(calls).toBe(2);
    expect(notifiedWait).toBe(1);
    expect(ticks.length).toBeGreaterThanOrEqual(1);
  });
});
