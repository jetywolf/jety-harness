import { EventEmitter } from "node:events";
import type { JsonObject, RunEvent, RunEventType } from "../types.js";
import type { RuntimeStore } from "../persistence/store.js";
import { id } from "../util/ids.js";
import { Logger } from "../util/logger.js";

export interface EventSink {
  write(event: RunEvent): Promise<void>;
}

export class JsonlEventSink implements EventSink {
  constructor(private readonly writeLine: (line: string) => Promise<void>) {}
  async write(event: RunEvent): Promise<void> { await this.writeLine(`${JSON.stringify(event)}\n`); }
}

export class RunEventBus {
  #emitter = new EventEmitter();
  #sinks: EventSink[] = [];

  constructor(
    private readonly store: RuntimeStore,
    private readonly logger: Logger,
  ) {
    this.#emitter.setMaxListeners(1_000);
  }

  addSink(sink: EventSink): void {
    this.#sinks.push(sink);
  }

  async emit(runId: string, sessionId: string, type: RunEventType, data: JsonObject = {}): Promise<RunEvent> {
    const persisted = await this.store.appendEvent({
      id: id("evt"),
      runId,
      sessionId,
      type,
      timestamp: new Date().toISOString(),
      data,
    });
    this.#emitter.emit(`run:${runId}`, persisted);
    for (const sink of this.#sinks) {
      sink.write(persisted).catch((error: unknown) => this.logger.warn("Event sink failed", { eventId: persisted.id, error: String(error) }));
    }
    return persisted;
  }

  async *subscribe(runId: string, options: { afterSequence?: number; signal?: AbortSignal; heartbeatMs?: number } = {}): AsyncGenerator<RunEvent | { heartbeat: true; timestamp: string }> {
    let cursor = options.afterSequence ?? 0;
    const backlog = await this.store.listEvents(runId, cursor, 10_000);
    for (const event of backlog) {
      cursor = event.sequence ?? cursor;
      yield event;
    }

    const queue: RunEvent[] = [];
    let wake: (() => void) | undefined;
    const listener = (event: RunEvent) => {
      if ((event.sequence ?? 0) <= cursor) return;
      queue.push(event);
      wake?.();
      wake = undefined;
    };
    this.#emitter.on(`run:${runId}`, listener);
    const heartbeatMs = options.heartbeatMs ?? 15_000;
    try {
      while (!options.signal?.aborted) {
        if (queue.length === 0) {
          const heartbeat = new Promise<"heartbeat">((resolve) => setTimeout(() => resolve("heartbeat"), heartbeatMs));
          const eventReady = new Promise<"event">((resolve) => { wake = () => resolve("event"); });
          const abort = options.signal
            ? new Promise<"abort">((resolve) => options.signal!.addEventListener("abort", () => resolve("abort"), { once: true }))
            : new Promise<never>(() => undefined);
          const outcome = await Promise.race([heartbeat, eventReady, abort]);
          if (outcome === "abort") break;
          if (outcome === "heartbeat") {
            yield { heartbeat: true, timestamp: new Date().toISOString() };
            continue;
          }
        }
        while (queue.length) {
          const event = queue.shift()!;
          cursor = event.sequence ?? cursor;
          yield event;
        }
      }
    } finally {
      this.#emitter.off(`run:${runId}`, listener);
    }
  }
}
