import { FunctionDeclaration, ToolCallItem, ToolExecutionResult, ToolProfileMode } from "../types";

export interface ToolDefinition {
  declaration: FunctionDeclaration;
  isWrite: boolean;
  group?: "vault" | "web_media";
  /** Extracts target resource path(s) so writes to the same path serialize while different paths run in parallel. */
  getLockKeys?: (args: Record<string, unknown>) => string[];
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export type WriteConfirmationHandler = (
  writeCalls: Array<{ toolName: string; args: Record<string, unknown> }>
) => Promise<boolean>;

export class ToolEngine {
  private tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    this.tools.set(tool.declaration.name, tool);
  }

  getDeclarations(profile: ToolProfileMode = "all"): FunctionDeclaration[] {
    const out: FunctionDeclaration[] = [];
    for (const t of this.tools.values()) {
      if (profile === "vault_only" && t.group === "web_media") continue;
      out.push(t.declaration);
    }
    return out;
  }

  /**
   * Executes a batch of tool calls in parallel:
   * - All read-only tools run concurrently (up to `concurrency`).
   * - Write tools on different lock keys run concurrently; writes sharing a lock key run sequentially.
   * - If `confirmWrites` is provided and there are write calls, asks ONCE for the entire batch.
   */
  async executeBatch(
    calls: ToolCallItem[],
    options: {
      concurrency?: number;
      confirmWrites?: WriteConfirmationHandler;
      onToolStart?: (call: ToolCallItem) => void;
      onToolFinish?: (result: ToolExecutionResult) => void;
    } = {}
  ): Promise<ToolExecutionResult[]> {
    if (calls.length === 0) return [];

    const concurrency = Math.max(1, options.concurrency ?? 8);

    // Batch write confirmation: 1 prompt for all writes in this turn
    if (options.confirmWrites) {
      const writeCalls = calls.filter((c) => this.tools.get(c.name)?.isWrite);
      if (writeCalls.length > 0) {
        const approved = await options.confirmWrites(
          writeCalls.map((c) => ({ toolName: c.name, args: c.args }))
        );
        if (!approved) {
          return calls.map((c) => ({
            toolName: c.name,
            args: c.args,
            id: c.id,
            success: false,
            error: "User declined write permission for this batch.",
            durationMs: 0
          }));
        }
      }
    }

    // Track per-resource promise chains so writes to the same path never race
    const lockChains = new Map<string, Promise<void>>();
    const results = new Array<ToolExecutionResult>(calls.length);

    let active = 0;
    const waitQueue: Array<() => void> = [];
    const acquireSlot = async () => {
      if (active < concurrency) {
        active++;
        return;
      }
      await new Promise<void>((resolve) => waitQueue.push(resolve));
      active++;
    };
    const releaseSlot = () => {
      active--;
      const next = waitQueue.shift();
      if (next) next();
    };

    const runOne = async (call: ToolCallItem, index: number) => {
      const def = this.tools.get(call.name);
      const lockKeys =
        def?.isWrite && def.getLockKeys ? def.getLockKeys(call.args).filter(Boolean) : [];

      const prevPromises = lockKeys
        .map((k) => lockChains.get(k))
        .filter((p): p is Promise<void> => Boolean(p));

      let releaseLock!: () => void;
      const currentLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      for (const k of lockKeys) {
        lockChains.set(k, currentLock);
      }

      try {
        if (prevPromises.length > 0) {
          await Promise.all(prevPromises);
        }
        await acquireSlot();
        const start = Date.now();
        options.onToolStart?.(call);

        if (!def) {
          const res: ToolExecutionResult = {
            toolName: call.name,
            args: call.args,
            id: call.id,
            success: false,
            error: `Unknown tool: ${call.name}`,
            durationMs: Date.now() - start
          };
          results[index] = res;
          options.onToolFinish?.(res);
          return;
        }

        try {
          const data = await def.execute(call.args);
          const res: ToolExecutionResult = {
            toolName: call.name,
            args: call.args,
            id: call.id,
            success: true,
            data,
            durationMs: Date.now() - start
          };
          results[index] = res;
          options.onToolFinish?.(res);
        } catch (err) {
          const res: ToolExecutionResult = {
            toolName: call.name,
            args: call.args,
            id: call.id,
            success: false,
            error: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - start
          };
          results[index] = res;
          options.onToolFinish?.(res);
        } finally {
          releaseSlot();
        }
      } finally {
        releaseLock();
      }
    };

    await Promise.all(calls.map((call, i) => runOne(call, i)));
    return results;
  }
}
