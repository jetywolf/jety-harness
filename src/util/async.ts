import { JetyError } from "./errors.js";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

export function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((value): value is AbortSignal => value !== undefined);
  if (active.length === 0) return new AbortController().signal;
  if (active.length === 1) return active[0]!;
  return AbortSignal.any(active);
}

export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
  label = "operation",
): Promise<T> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = combineSignals(parentSignal, timeout);
  try {
    return await operation(signal);
  } catch (error) {
    if (timeout.aborted && !parentSignal?.aborted) {
      throw new JetyError("TIMEOUT", `${label} exceeded ${timeoutMs}ms`, { status: 504, retriable: true, cause: error });
    }
    throw error;
  }
}

export class Semaphore {
  readonly capacity: number;
  #active = 0;
  #queue: Array<() => void> = [];

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Semaphore capacity must be >= 1");
    this.capacity = capacity;
  }

  get active(): number {
    return this.#active;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    if (this.#active < this.capacity) {
      this.#active += 1;
      return () => this.release();
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = this.#queue.indexOf(wake);
        if (index >= 0) this.#queue.splice(index, 1);
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#queue.push(wake);
    });
    this.#active += 1;
    return () => this.release();
  }

  private release(): void {
    if (this.#active <= 0) throw new Error("Semaphore released too many times");
    this.#active -= 1;
    this.#queue.shift()?.();
  }

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

export class KeyedSemaphore {
  #semaphores = new Map<string, Semaphore>();

  constructor(private readonly defaultCapacity = 1) {}

  run<T>(key: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let semaphore = this.#semaphores.get(key);
    if (!semaphore) {
      semaphore = new Semaphore(this.defaultCapacity);
      this.#semaphores.set(key, semaphore);
    }
    return semaphore.run(operation, signal);
  }
}

export async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const semaphore = new Semaphore(Math.max(1, concurrency));
  return Promise.all(values.map((value, index) => semaphore.run(() => mapper(value, index))));
}

export function exponentialBackoff(attempt: number, baseMs = 250, maxMs = 8_000): number {
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.min(maxMs, Math.round(baseMs * 2 ** Math.max(0, attempt - 1) * jitter));
}
