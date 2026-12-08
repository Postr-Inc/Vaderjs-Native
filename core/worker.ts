/**
 * Worker chunk (lazy-loaded).
 * Pool-backed numeric aggregates over large arrays.
 */

export type VaderWorkerOperation = "sum" | "min" | "max" | "count";
export interface VaderWorkerTask { operation: VaderWorkerOperation; values: number[]; }

const WORKER_SYNC_THRESHOLD = 20_000;
const WORKER_POOL_SIZE = 2;
let workerPool: Worker[] = [];
let workerPoolCursor = 0;
let workerBlobUrl: string | null = null;
let workerPoolFailed = false;

function getWorkerPool(): Worker[] {
  if (workerPool.length || workerPoolFailed || typeof Worker === "undefined" ||
      typeof Blob === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) return workerPool;
  const source = `self.onmessage = (e) => {
    const { id, operation, values } = e.data;
    try {
      let result;
      if (operation === "sum") result = values.reduce((a, b) => a + b, 0);
      else if (operation === "min") result = values.length ? Math.min(...values) : Infinity;
      else if (operation === "max") result = values.length ? Math.max(...values) : -Infinity;
      else if (operation === "count") result = values.length;
      else throw new Error("Unsupported worker operation");
      self.postMessage({ id, result });
    } catch (error) { self.postMessage({ id, error: String(error) }); }
  };`;
  try {
    workerBlobUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    for (let i = 0; i < WORKER_POOL_SIZE; i++) workerPool.push(new Worker(workerBlobUrl));
  } catch {
    workerPoolFailed = true;
    workerPool.forEach((w) => w.terminate());
    workerPool = [];
    if (workerBlobUrl) URL.revokeObjectURL(workerBlobUrl);
    workerBlobUrl = null;
  }
  return workerPool;
}

let workerRequestId = 0;
function runWorkerChunk(worker: Worker, operation: VaderWorkerOperation, values: number[]): Promise<number> {
  const id = ++workerRequestId;
  return new Promise((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.data?.id !== id) return;
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      if (event.data.error) reject(new Error(event.data.error));
      else resolve(event.data.result as number);
    };
    const onError = (event: ErrorEvent) => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      reject(new Error(event.message || "Worker task failed"));
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.postMessage({ id, operation, values });
  });
}

/**
 * Runs a numeric aggregate over an array. Large inputs (> 20 000 items) are
 * split across a worker pool; small inputs are computed synchronously.
 *
 * @example
 * const total = await runWorkerTask({ operation: "sum", values: bigArray });
 */
export async function runWorkerTask(task: VaderWorkerTask): Promise<number> {
  const values = task.values;
  if (!Array.isArray(values) || values.some((v) => typeof v !== "number")) throw new TypeError("Worker task values must be numbers.");
  const operation = task.operation;
  if (!["sum", "min", "max", "count"].includes(operation)) throw new Error(`Unsupported worker operation: ${operation}`);
  const sync = () => {
    if (operation === "count") return values.length;
    if (operation === "sum") return values.reduce((a, b) => a + b, 0);
    if (operation === "min") return values.length ? Math.min(...values) : Infinity;
    return values.length ? Math.max(...values) : -Infinity;
  };
  if (values.length < WORKER_SYNC_THRESHOLD) return sync();
  const pool = getWorkerPool();
  if (!pool.length) return sync();
  const chunks = Array.from({ length: pool.length }, (_, i) =>
    values.slice(Math.floor((values.length * i) / pool.length), Math.floor((values.length * (i + 1)) / pool.length)));
  const results = await Promise.all(chunks.map((c, i) =>
    runWorkerChunk(pool[(workerPoolCursor + i) % pool.length], operation, c)));
  workerPoolCursor = (workerPoolCursor + 1) % pool.length;
  if (operation === "sum" || operation === "count") return results.reduce((a, b) => a + b, 0);
  return operation === "min" ? Math.min(...results) : Math.max(...results);
}