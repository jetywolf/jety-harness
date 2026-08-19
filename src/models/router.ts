import type { CostUsage, ModelCapabilities, ModelPolicy, ModelProvider, ModelRequest, ModelResponse, ModelRouteCandidate, ModelStreamEvent } from "../types.js";
import { JetyError, asError } from "../util/errors.js";
import { exponentialBackoff, sleep } from "../util/async.js";

interface CircuitState {
  failures: number;
  openUntil: number;
  lastError?: string;
}

function supports(actual: ModelCapabilities, required: Partial<ModelCapabilities> | undefined): boolean {
  if (!required) return true;
  return Object.entries(required).every(([key, value]) => value === undefined || actual[key as keyof ModelCapabilities] === value);
}

function costFor(candidate: ModelRouteCandidate, response: ModelResponse): CostUsage {
  const inputUsd = response.usage.inputTokens / 1_000_000 * (candidate.inputCostPerMillion ?? 0);
  const outputUsd = response.usage.outputTokens / 1_000_000 * (candidate.outputCostPerMillion ?? 0);
  return { inputUsd, outputUsd, totalUsd: inputUsd + outputUsd };
}

export interface RoutedModelResult {
  response: ModelResponse;
  candidate: ModelRouteCandidate;
  cost: CostUsage;
  attempts: Array<{ candidate: ModelRouteCandidate; error?: string; durationMs: number }>;
}

export class ModelRouter {
  #providers = new Map<string, ModelProvider>();
  #circuits = new Map<string, CircuitState>();

  register(provider: ModelProvider, options: { replace?: boolean } = {}): () => void {
    if (this.#providers.has(provider.id) && !options.replace) throw new Error(`Provider already registered: ${provider.id}`);
    this.#providers.set(provider.id, provider);
    return () => this.#providers.delete(provider.id);
  }

  unregister(providerId: string): boolean { return this.#providers.delete(providerId); }

  get(providerId: string): ModelProvider | undefined { return this.#providers.get(providerId); }
  require(providerId: string): ModelProvider {
    const provider = this.get(providerId);
    if (!provider) throw new JetyError("PROVIDER_NOT_FOUND", `Model provider not found: ${providerId}`, { status: 500 });
    return provider;
  }
  list(): ModelProvider[] { return [...this.#providers.values()]; }

  private candidates(policy: ModelPolicy): ModelRouteCandidate[] {
    return [...policy.candidates]
      .filter((candidate) => {
        const provider = this.#providers.get(candidate.providerId);
        if (!provider || !supports(provider.capabilities, candidate.requiredCapabilities)) return false;
        const circuit = this.#circuits.get(`${candidate.providerId}:${candidate.model}`);
        return !circuit || circuit.openUntil <= Date.now();
      })
      .sort((a, b) => a.priority - b.priority || (b.weight ?? 1) - (a.weight ?? 1));
  }

  async execute(
    request: Omit<ModelRequest, "model">,
    policy: ModelPolicy,
    options: {
      stream?: boolean;
      onStreamEvent?: (event: ModelStreamEvent, candidate: ModelRouteCandidate) => Promise<void> | void;
      maxRetriesPerCandidate?: number;
      onCandidate?: (candidate: ModelRouteCandidate) => Promise<void> | void;
    } = {},
  ): Promise<RoutedModelResult> {
    const candidates = this.candidates(policy);
    if (!candidates.length) throw new JetyError("NO_MODEL_ROUTE", "No healthy model route satisfies the requested capabilities", { status: 503, retriable: true });
    const attempts: RoutedModelResult["attempts"] = [];
    let lastError: Error | undefined;
    for (const candidate of candidates) {
      const provider = this.require(candidate.providerId);
      await options.onCandidate?.(candidate);
      const retries = options.maxRetriesPerCandidate ?? 1;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        const started = Date.now();
        try {
          const modelRequest: ModelRequest = { ...request, model: candidate.model };
          let response: ModelResponse;
          if (options.stream && provider.stream) {
            let completed: ModelResponse | undefined;
            for await (const event of provider.stream(modelRequest)) {
              await options.onStreamEvent?.(event, candidate);
              if (event.type === "response_completed") completed = event.response;
              if (event.type === "response_error") throw event.error;
            }
            if (!completed) throw new JetyError("INCOMPLETE_MODEL_STREAM", `${candidate.providerId}/${candidate.model} stream ended without completion`, { status: 502, retriable: true });
            response = completed;
          } else response = await provider.generate(modelRequest);
          attempts.push({ candidate, durationMs: Date.now() - started });
          this.#circuits.delete(`${candidate.providerId}:${candidate.model}`);
          return { response, candidate, cost: costFor(candidate, response), attempts };
        } catch (error) {
          lastError = asError(error);
          attempts.push({ candidate, error: lastError.message, durationMs: Date.now() - started });
          const code = error instanceof JetyError ? error.code : lastError.name;
          const retriable = error instanceof JetyError ? error.retriable : true;
          if (retriable && attempt < retries) {
            await sleep(exponentialBackoff(attempt + 1), request.signal);
            continue;
          }
          const key = `${candidate.providerId}:${candidate.model}`;
          const previous = this.#circuits.get(key) ?? { failures: 0, openUntil: 0 };
          const failures = previous.failures + 1;
          this.#circuits.set(key, { failures, openUntil: failures >= 3 ? Date.now() + Math.min(60_000, 2 ** failures * 1_000) : 0, lastError: lastError.message });
          if (!policy.fallbackOn.includes(code) && !retriable) throw error;
          break;
        }
      }
    }
    throw new JetyError("ALL_MODEL_ROUTES_FAILED", `All model routes failed: ${lastError?.message ?? "unknown error"}`, { status: 502, retriable: true, cause: lastError, details: { attempts: attempts.map((attempt) => ({ providerId: attempt.candidate.providerId, model: attempt.candidate.model, error: attempt.error ?? null, durationMs: attempt.durationMs })) } });
  }
}
