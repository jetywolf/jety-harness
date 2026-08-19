import type {
  Directive,
  JsonObject,
  JsonValue,
  MemoryQuery,
  MemoryRecord,
  MemorySearchResult,
  Message,
  ModelProvider,
  ModelRequest,
} from "../types.js";
import type { RuntimeStore } from "../persistence/store.js";
import type { RunEventBus } from "../events/event-bus.js";
import { id } from "../util/ids.js";
import { lexicalScore, tokenizeForSearch } from "../util/text.js";
import { safeJsonParse } from "../util/json.js";
import { SecretRedactor } from "../security/redaction.js";

export interface MemoryCandidate {
  category: MemoryRecord["category"];
  key?: string;
  content: string;
  value?: JsonValue;
  tags?: string[];
  importance?: number;
  confidence?: number;
  sensitivity?: MemoryRecord["sensitivity"];
  expiresAt?: string;
}

export interface MemoryExtractor {
  extract(messages: Message[], context: { userId?: string; workspaceId?: string; sessionId: string; signal: AbortSignal }): Promise<MemoryCandidate[]>;
}

function cosine(a: number[] | undefined, b: number[] | undefined): number {
  if (!a?.length || !b?.length || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}

function recencyScore(timestamp: string, halfLifeDays = 30): number {
  const ageDays = Math.max(0, Date.now() - Date.parse(timestamp)) / 86_400_000;
  return Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
}

function clamp01(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

export class ModelMemoryExtractor implements MemoryExtractor {
  constructor(
    private readonly provider: ModelProvider,
    private readonly model: string,
    private readonly maxCandidates = 12,
  ) {}

  async extract(messages: Message[], context: { userId?: string; workspaceId?: string; sessionId: string; signal: AbortSignal }): Promise<MemoryCandidate[]> {
    const directives: Directive[] = [{
      id: "memory-extractor",
      authority: "system",
      source: "memory",
      immutable: true,
      text: [
        "Extract only durable information that will materially improve future interactions.",
        "Do not store transient requests, assistant guesses, secrets, credentials, authentication tokens, or raw health/legal/financial details unless the user clearly asked for them to be remembered.",
        "Prefer explicit user statements. Distinguish instruction, preference, fact, project, and episode.",
        "Return JSON only: {\"memories\":[{\"category\":...,\"key\":...,\"content\":...,\"value\":...,\"tags\":[],\"importance\":0..1,\"confidence\":0..1,\"sensitivity\":\"normal|sensitive|secret\"}]}",
        `Return at most ${this.maxCandidates} items. Return an empty array when nothing is durable.`,
      ].join("\n"),
    }];
    const request: ModelRequest = {
      runId: `memory-${context.sessionId}`,
      sessionId: context.sessionId,
      model: this.model,
      directives,
      messages,
      tools: [],
      toolChoice: "none",
      maxOutputTokens: 1_500,
      responseSchema: {
        type: "object",
        properties: {
          memories: {
            type: "array",
            maxItems: this.maxCandidates,
            items: {
              type: "object",
              properties: {
                category: { type: "string", enum: ["instruction", "preference", "fact", "project", "episode", "custom"] },
                key: { type: ["string", "null"] },
                content: { type: "string" },
                value: {},
                tags: { type: "array", items: { type: "string" } },
                importance: { type: "number", minimum: 0, maximum: 1 },
                confidence: { type: "number", minimum: 0, maximum: 1 },
                sensitivity: { type: "string", enum: ["normal", "sensitive", "secret"] },
              },
              required: ["category", "key", "content", "value", "tags", "importance", "confidence", "sensitivity"],
              additionalProperties: false,
            },
          },
        },
        required: ["memories"],
        additionalProperties: false,
      },
      parallelToolCalls: false,
      metadata: { purpose: "memory_extraction" },
      signal: context.signal,
    };
    const response = await this.provider.generate(request);
    const parsed = safeJsonParse<{ memories?: MemoryCandidate[] }>(response.text);
    return (parsed?.memories ?? []).slice(0, this.maxCandidates).filter((candidate) => typeof candidate.content === "string" && candidate.content.trim().length > 0);
  }
}

export class MemoryManager {
  constructor(
    private readonly store: RuntimeStore,
    private readonly events: RunEventBus,
    private readonly options: {
      embeddingProvider?: ModelProvider;
      embeddingModel?: string;
      extractor?: MemoryExtractor;
      redactor?: SecretRedactor;
      minimumAutoImportance?: number;
      minimumAutoConfidence?: number;
    } = {},
  ) {}

  async remember(
    input: MemoryCandidate & { scope: MemoryRecord["scope"]; scopeId: string; provenance?: JsonObject },
    event?: { runId: string; sessionId: string },
  ): Promise<MemoryRecord> {
    const now = new Date().toISOString();
    const content = this.options.redactor?.redactText(input.content.trim()) ?? input.content.trim();
    const sensitivity = input.sensitivity ?? "normal";
    if (sensitivity === "secret") throw new Error("Secret memories are not persisted; store secret references in the secret provider instead");
    const existing = input.key ? await this.store.getMemoryByKey(input.scope, input.scopeId, input.key) : undefined;
    const embedding = this.options.embeddingProvider?.embed
      ? (await this.options.embeddingProvider.embed([content], this.options.embeddingModel))[0]
      : existing?.embedding;
    const record: MemoryRecord = {
      id: existing?.id ?? id("mem"),
      scope: input.scope,
      scopeId: input.scopeId,
      category: input.category,
      ...(input.key ? { key: input.key } : {}),
      content,
      ...(input.value !== undefined ? { value: input.value } : {}),
      tags: [...new Set(input.tags ?? [])],
      importance: clamp01(input.importance, 0.5),
      confidence: clamp01(input.confidence, 0.8),
      sensitivity,
      provenance: input.provenance ?? {},
      ...(embedding ? { embedding } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.accessedAt ? { accessedAt: existing.accessedAt } : {}),
    };
    await this.store.putMemory(record);
    if (event) await this.events.emit(event.runId, event.sessionId, existing ? "memory.updated" : "memory.created", { memoryId: record.id, scope: record.scope, scopeId: record.scopeId, category: record.category, key: record.key ?? null });
    return record;
  }

  async search(query: MemoryQuery, event?: { runId: string; sessionId: string }): Promise<MemorySearchResult[]> {
    const candidates = await this.store.lexicalSearchMemories(query, Math.max(30, query.limit * 6));
    const seen = new Set(candidates.map((item) => item.memory.id));
    if (candidates.length < query.limit * 2) {
      for (const memory of await this.store.listRecentMemories({ ...query, limit: Math.max(30, query.limit * 4) })) {
        if (!seen.has(memory.id)) candidates.push({ memory, lexicalScore: lexicalScore(query.text, `${memory.key ?? ""} ${memory.content} ${memory.tags.join(" ")}`) });
      }
    }
    const queryEmbedding = this.options.embeddingProvider?.embed
      ? (await this.options.embeddingProvider.embed([query.text], this.options.embeddingModel))[0]
      : undefined;
    const queryTokens = new Set(tokenizeForSearch(query.text));
    const results = candidates
      .filter(({ memory }) => !query.tags?.length || query.tags.every((tag) => memory.tags.includes(tag)))
      .map(({ memory, lexicalScore: lexical }) => {
        const semantic = Math.max(0, cosine(queryEmbedding, memory.embedding));
        const recency = recencyScore(memory.updatedAt, memory.category === "episode" ? 14 : 90);
        const tagOverlap = memory.tags.filter((tag) => queryTokens.has(tag.toLowerCase())).length / Math.max(1, memory.tags.length);
        const score = lexical * 0.42 + semantic * 0.28 + recency * 0.1 + memory.importance * 0.12 + memory.confidence * 0.05 + tagOverlap * 0.03;
        return { memory, score, lexicalScore: lexical, semanticScore: semantic, recencyScore: recency };
      })
      .sort((a, b) => b.score - a.score || b.memory.importance - a.memory.importance)
      .slice(0, query.limit);
    await this.store.touchMemories(results.map((result) => result.memory.id), new Date().toISOString());
    if (event) await this.events.emit(event.runId, event.sessionId, "memory.retrieved", { query: query.text, memoryIds: results.map((result) => result.memory.id), scores: results.map((result) => result.score) });
    return results;
  }

  async forget(id: string, event?: { runId: string; sessionId: string }): Promise<void> {
    await this.store.deleteMemory(id);
    if (event) await this.events.emit(event.runId, event.sessionId, "memory.forgotten", { memoryId: id });
  }

  async consolidate(
    messages: Message[],
    context: {
      runId: string;
      sessionId: string;
      userId?: string;
      workspaceId?: string;
      signal: AbortSignal;
    },
  ): Promise<MemoryRecord[]> {
    if (!this.options.extractor) return [];
    const candidates = await this.options.extractor.extract(messages, context);
    const minimumImportance = this.options.minimumAutoImportance ?? 0.55;
    const minimumConfidence = this.options.minimumAutoConfidence ?? 0.7;
    const records: MemoryRecord[] = [];
    for (const candidate of candidates) {
      if (clamp01(candidate.importance, 0.5) < minimumImportance || clamp01(candidate.confidence, 0.5) < minimumConfidence) continue;
      const scope = candidate.category === "episode" ? "session" : context.userId ? "user" : context.workspaceId ? "workspace" : "session";
      const scopeId = scope === "user" ? context.userId! : scope === "workspace" ? context.workspaceId! : context.sessionId;
      records.push(await this.remember({
        ...candidate,
        scope,
        scopeId,
        provenance: { source: "auto_consolidation", runId: context.runId, sessionId: context.sessionId },
      }, context));
    }
    return records;
  }
}
