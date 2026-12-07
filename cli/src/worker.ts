import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import { LintEngine } from "../../server/src/engine.js";
import type { SourceMapper } from "../../server/src/parser.js";
import { ALL_RULES } from "../../server/src/rules/index.js";
import type {
  LintOffense,
  LintRule,
  WorkspaceConfig,
} from "../../server/src/types.js";
import {
  type CliOffense,
  diagnosticSeverityToCli,
} from "./types.js";

export const PARALLEL_FILE_THRESHOLD = 32;
export const MAX_PARALLEL_WORKERS = 8;

export function defaultWorkerCount(): number {
  const cpuCount =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.min(Math.max(1, cpuCount), MAX_PARALLEL_WORKERS);
}

export function matchesCopFilter(
  code: string,
  list: readonly string[]
): boolean {
  const department = code.includes("/") ? code.slice(0, code.indexOf("/")) : code;
  return list.includes(code) || list.includes(department);
}

export function selectRules(
  only: readonly string[],
  except: readonly string[]
): readonly LintRule[] {
  return ALL_RULES.filter((rule) => {
    if (only.length > 0 && !matchesCopFilter(rule.code, only)) {
      return false;
    }
    if (except.length > 0 && matchesCopFilter(rule.code, except)) {
      return false;
    }
    return true;
  });
}

export function extractSourceLine(
  mapper: SourceMapper,
  zeroBasedLine: number
): string {
  const buf = mapper.buffer;
  const lineStart = mapper.lineStartByte(zeroBasedLine);
  let lineEnd = lineStart;
  while (lineEnd < buf.length && buf[lineEnd] !== 0x0a) {
    lineEnd++;
  }
  const contentEnd =
    lineEnd > lineStart && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
  return buf.subarray(lineStart, contentEnd).toString("utf8");
}

export function toCliOffense(
  offense: LintOffense,
  mapper: SourceMapper,
  corrected = false
): CliOffense {
  const range = mapper.byteRangeToLspRange(offense.startOffset, offense.length);
  return {
    severity: diagnosticSeverityToCli(offense.severity),
    message: offense.message,
    cop_name: offense.code,
    corrected,
    correctable: offense.fix?.safe === true,
    location: {
      start_line: range.start.line + 1,
      start_column: range.start.character + 1,
      last_line: range.end.line + 1,
      last_column: range.end.character + 1,
    },
    sourceLine: extractSourceLine(mapper, range.start.line),
  };
}

export interface WorkerLintTask {
  index: number;
  displayPath: string;
  absPath: string;
  source: string;
  configIndex: number;
  configRoot: string;
  cacheKey?: string;
  cacheHash?: string;
}

export interface WorkerLintResult {
  index: number;
  displayPath: string;
  absPath: string;
  offenses: CliOffense[];
  cacheKey?: string;
  cacheHash?: string;
}

const WORKER_PAYLOAD_TAG = "__prismcop_worker_v1__";

interface WorkerInitPayload {
  __tag: typeof WORKER_PAYLOAD_TAG;
  only: string[];
  except: string[];
  configs: WorkspaceConfig[];
  tasks: WorkerLintTask[];
}

type WorkerResponseMessage =
  | { ok: true; results: WorkerLintResult[] }
  | { ok: false; error: string };

export async function lintTasksInProcess(
  tasks: readonly WorkerLintTask[],
  configs: readonly WorkspaceConfig[],
  only: readonly string[],
  except: readonly string[]
): Promise<WorkerLintResult[]> {
  const activeRules = selectRules(only, except);
  const forcedRules = only.length > 0 ? new Set(only) : undefined;
  const engine = new LintEngine(activeRules, { forcedRules });
  const filterSyntax =
    only.length > 0 && !matchesCopFilter("Lint/Syntax", only);

  const results: WorkerLintResult[] = [];
  for (const task of tasks) {
    const config = configs[task.configIndex]!;
    const res = await engine.lint(
      task.source,
      task.absPath,
      config,
      task.configRoot
    );
    const filteredOffenses = filterSyntax
      ? res.offenses.filter((o) => o.code !== "Lint/Syntax")
      : res.offenses;

    results.push({
      index: task.index,
      displayPath: task.displayPath,
      absPath: task.absPath,
      offenses: filteredOffenses.map((o) =>
        toCliOffense(o, res.parsed.mapper, false)
      ),
      cacheKey: task.cacheKey,
      cacheHash: task.cacheHash,
    });
  }

  return results;
}

/**
 * Resolves the bundled CJS worker script (`dist/cli-worker.js`) relative to
 * either the bundled CLI (`dist/cli.js`) or TypeScript source (`cli/src/worker.ts`).
 */
export function resolveWorkerScriptPath(): string | null {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const sibling = path.join(currentDir, "cli-worker.js");
    if (existsSync(sibling)) {
      return sibling;
    }
    const builtDist = path.resolve(currentDir, "../../dist/cli-worker.js");
    if (existsSync(builtDist)) {
      return builtDist;
    }
  } catch {
    // Ignore resolution failures and fall back to in-process execution
  }
  return null;
}

export interface WorkerPoolOptions {
  only: string[];
  except: string[];
  workerCount: number;
  workerScriptPath?: string | null;
}

export interface WorkerPoolResult {
  results: WorkerLintResult[];
  workersUsed: number;
}

/**
 * Distributes `tasks` across up to `options.workerCount` `node:worker_threads`
 * workers (each initializing `@ruby/prism` WASM once) and returns results
 * deterministically ordered by `task.index`.
 */
export async function runWorkerPool(
  tasks: readonly WorkerLintTask[],
  configs: readonly WorkspaceConfig[],
  options: WorkerPoolOptions
): Promise<WorkerPoolResult> {
  if (tasks.length === 0) {
    return { results: [], workersUsed: 0 };
  }

  const effectiveWorkers = Math.min(
    Math.max(1, Math.floor(options.workerCount)),
    tasks.length
  );

  const scriptPath =
    options.workerScriptPath !== undefined
      ? options.workerScriptPath
      : resolveWorkerScriptPath();

  if (effectiveWorkers <= 1 || !scriptPath || !existsSync(scriptPath)) {
    const results = await lintTasksInProcess(
      tasks,
      configs,
      options.only,
      options.except
    );
    results.sort((a, b) => a.index - b.index);
    return { results, workersUsed: 1 };
  }

  // Round-robin distribution balances large and small files across workers
  const chunks: WorkerLintTask[][] = Array.from(
    { length: effectiveWorkers },
    () => []
  );
  for (let i = 0; i < tasks.length; i++) {
    chunks[i % effectiveWorkers]!.push(tasks[i]!);
  }

  const activeWorkers: Worker[] = [];

  const runChunk = (chunk: WorkerLintTask[]): Promise<WorkerLintResult[]> =>
    new Promise((resolve, reject) => {
      const payload: WorkerInitPayload = {
        __tag: WORKER_PAYLOAD_TAG,
        only: options.only,
        except: options.except,
        configs: [...configs],
        tasks: chunk,
      };
      const worker = new Worker(scriptPath, { workerData: payload });
      activeWorkers.push(worker);

      let settled = false;

      worker.on("message", (msg: WorkerResponseMessage) => {
        if (settled) return;
        settled = true;
        void worker.terminate();
        if (msg.ok) {
          resolve(msg.results);
        } else {
          reject(new Error(msg.error));
        }
      });

      worker.on("error", (err) => {
        if (settled) return;
        settled = true;
        void worker.terminate();
        reject(err);
      });

      worker.on("exit", (code) => {
        if (settled) return;
        settled = true;
        if (code !== 0) {
          reject(new Error(`PrismCop worker exited with code ${code}`));
        } else {
          reject(new Error("PrismCop worker exited without returning results"));
        }
      });
    });

  try {
    const chunkResults = await Promise.all(chunks.map(runChunk));
    const merged = chunkResults.flat();
    merged.sort((a, b) => a.index - b.index);
    return { results: merged, workersUsed: effectiveWorkers };
  } catch (err) {
    await Promise.allSettled(activeWorkers.map((w) => w.terminate()));
    throw err;
  }
}

// Worker thread entry point when spawned via `new Worker(...)`
if (
  !isMainThread &&
  parentPort &&
  workerData &&
  typeof workerData === "object" &&
  (workerData as { __tag?: unknown }).__tag === WORKER_PAYLOAD_TAG
) {
  const payload = workerData as WorkerInitPayload;
  lintTasksInProcess(
    payload.tasks,
    payload.configs,
    payload.only,
    payload.except
  )
    .then((results) => {
      const msg: WorkerResponseMessage = { ok: true, results };
      parentPort!.postMessage(msg);
    })
    .catch((err: unknown) => {
      const msg: WorkerResponseMessage = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      parentPort!.postMessage(msg);
    });
}
