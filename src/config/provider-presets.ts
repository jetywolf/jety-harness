import type { RuntimeConfig } from "../types.js";

type ProviderConfig = RuntimeConfig["providers"][number];

export const PROVIDER_PRESET_IDS = [
  "mock",
  "openai",
  "anthropic",
  "azure",
  "gemini",
  "deepseek",
  "moonshot",
  "zhipu",
  "groq",
  "openrouter",
  "ollama",
  "siliconflow",
  "volcengine",
  "volcengine-openai",
  "compatible",
] as const;

export type ProviderPresetId = (typeof PROVIDER_PRESET_IDS)[number];

export interface ProviderPresetSpec {
  id: Exclude<ProviderPresetId, "mock" | "compatible">;
  label: string;
  protocol: "openai-responses" | "anthropic" | "openai-compatible" | "mock";
  providers: ProviderConfig[];
  agentProviderId: string;
  defaultModel: string;
  env: Array<{ name: string; description: string; required?: boolean }>;
  notes?: string;
}

export const PROVIDER_PRESETS: Record<Exclude<ProviderPresetId, "mock" | "compatible">, ProviderPresetSpec> = {
  openai: {
    id: "openai",
    label: "OpenAI",
    protocol: "openai-responses",
    providers: [{ id: "openai", type: "openai-responses", apiKeyEnv: "OPENAI_API_KEY" }],
    agentProviderId: "openai",
    defaultModel: "${OPENAI_MODEL:-gpt-5}",
    env: [{ name: "OPENAI_API_KEY", description: "OpenAI API key", required: true }, { name: "OPENAI_MODEL", description: "Model id, e.g. gpt-5" }],
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic Claude",
    protocol: "anthropic",
    providers: [{ id: "anthropic", type: "anthropic", apiKeyEnv: "ANTHROPIC_API_KEY" }],
    agentProviderId: "anthropic",
    defaultModel: "${ANTHROPIC_MODEL:-claude-sonnet-4-5}",
    env: [{ name: "ANTHROPIC_API_KEY", description: "Anthropic API key", required: true }, { name: "ANTHROPIC_MODEL", description: "Model id, e.g. claude-sonnet-4-5" }],
  },
  azure: {
    id: "azure",
    label: "Azure OpenAI",
    protocol: "openai-responses",
    providers: [{
      id: "azure-openai",
      type: "openai-responses",
      apiKeyEnv: "AZURE_OPENAI_API_KEY",
      baseUrl: "${AZURE_OPENAI_BASE_URL:-https://YOUR-RESOURCE.openai.azure.com/openai/v1}",
    }],
    agentProviderId: "azure-openai",
    defaultModel: "${AZURE_OPENAI_MODEL:-gpt-4o}",
    env: [
      { name: "AZURE_OPENAI_API_KEY", description: "Azure OpenAI API key", required: true },
      { name: "AZURE_OPENAI_BASE_URL", description: "Resource endpoint, e.g. https://YOUR-RESOURCE.openai.azure.com/openai/v1", required: true },
      { name: "AZURE_OPENAI_MODEL", description: "Deployment / model name" },
    ],
    notes: "Use the Azure OpenAI v1-compatible endpoint documented for your resource.",
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    protocol: "openai-compatible",
    providers: [{
      id: "gemini",
      type: "openai-compatible",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKeyEnv: "GEMINI_API_KEY",
    }],
    agentProviderId: "gemini",
    defaultModel: "${GEMINI_MODEL:-gemini-2.5-flash}",
    env: [{ name: "GEMINI_API_KEY", description: "Google AI Studio / Gemini API key", required: true }, { name: "GEMINI_MODEL", description: "Model id, e.g. gemini-2.5-flash" }],
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    protocol: "openai-compatible",
    providers: [{ id: "deepseek", type: "openai-compatible", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY" }],
    agentProviderId: "deepseek",
    defaultModel: "${DEEPSEEK_MODEL:-deepseek-chat}",
    env: [{ name: "DEEPSEEK_API_KEY", description: "DeepSeek API key", required: true }, { name: "DEEPSEEK_MODEL", description: "Model id, e.g. deepseek-chat or deepseek-reasoner" }],
  },
  moonshot: {
    id: "moonshot",
    label: "Moonshot / Kimi",
    protocol: "openai-compatible",
    providers: [{ id: "moonshot", type: "openai-compatible", baseUrl: "https://api.moonshot.cn/v1", apiKeyEnv: "MOONSHOT_API_KEY" }],
    agentProviderId: "moonshot",
    defaultModel: "${MOONSHOT_MODEL:-moonshot-v1-8k}",
    env: [{ name: "MOONSHOT_API_KEY", description: "Moonshot API key", required: true }, { name: "MOONSHOT_MODEL", description: "Model id, e.g. moonshot-v1-8k" }],
  },
  zhipu: {
    id: "zhipu",
    label: "Zhipu GLM",
    protocol: "openai-compatible",
    providers: [{ id: "zhipu", type: "openai-compatible", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyEnv: "ZHIPU_API_KEY" }],
    agentProviderId: "zhipu",
    defaultModel: "${ZHIPU_MODEL:-glm-4-flash}",
    env: [{ name: "ZHIPU_API_KEY", description: "Zhipu API key", required: true }, { name: "ZHIPU_MODEL", description: "Model id, e.g. glm-4-flash" }],
  },
  groq: {
    id: "groq",
    label: "Groq",
    protocol: "openai-compatible",
    providers: [{ id: "groq", type: "openai-compatible", baseUrl: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY" }],
    agentProviderId: "groq",
    defaultModel: "${GROQ_MODEL:-llama-3.3-70b-versatile}",
    env: [{ name: "GROQ_API_KEY", description: "Groq API key", required: true }, { name: "GROQ_MODEL", description: "Model id" }],
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    protocol: "openai-compatible",
    providers: [{ id: "openrouter", type: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY" }],
    agentProviderId: "openrouter",
    defaultModel: "${OPENROUTER_MODEL:-openai/gpt-4o}",
    env: [{ name: "OPENROUTER_API_KEY", description: "OpenRouter API key", required: true }, { name: "OPENROUTER_MODEL", description: "Provider/model slug" }],
  },
  ollama: {
    id: "ollama",
    label: "Ollama (local)",
    protocol: "openai-compatible",
    providers: [{ id: "ollama", type: "openai-compatible", baseUrl: "${OLLAMA_BASE_URL:-http://127.0.0.1:11434/v1}" }],
    agentProviderId: "ollama",
    defaultModel: "${OLLAMA_MODEL:-llama3.2}",
    env: [{ name: "OLLAMA_BASE_URL", description: "Ollama OpenAI-compatible base URL" }, { name: "OLLAMA_MODEL", description: "Local model tag" }],
    notes: "No API key required for default local Ollama.",
  },
  siliconflow: {
    id: "siliconflow",
    label: "SiliconFlow",
    protocol: "openai-compatible",
    providers: [{ id: "siliconflow", type: "openai-compatible", baseUrl: "https://api.siliconflow.cn/v1", apiKeyEnv: "SILICONFLOW_API_KEY" }],
    agentProviderId: "siliconflow",
    defaultModel: "${SILICONFLOW_MODEL:-deepseek-ai/DeepSeek-V3}",
    env: [{ name: "SILICONFLOW_API_KEY", description: "SiliconFlow API key", required: true }, { name: "SILICONFLOW_MODEL", description: "Model id on SiliconFlow" }],
  },
  volcengine: {
    id: "volcengine",
    label: "Volcengine Ark Coding Plan (Anthropic)",
    protocol: "anthropic",
    providers: [{ id: "ark", type: "anthropic", apiKeyEnv: "ANTHROPIC_AUTH_TOKEN", baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v1" }],
    agentProviderId: "ark",
    defaultModel: "${ARK_MODEL:-glm-5.3[1m]}",
    env: [{ name: "ANTHROPIC_AUTH_TOKEN", description: "Volcengine Ark API key", required: true }, { name: "ARK_MODEL", description: "Coding Plan model, e.g. glm-5.3[1m]" }],
    notes: "Anthropic-compatible Coding Plan endpoint. Do not use /api/v3 for Coding Plan quota.",
  },
  "volcengine-openai": {
    id: "volcengine-openai",
    label: "Volcengine Ark (OpenAI-compatible)",
    protocol: "openai-compatible",
    providers: [{ id: "ark", type: "openai-compatible", baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3", apiKeyEnv: "ARK_API_KEY" }],
    agentProviderId: "ark",
    defaultModel: "${ARK_MODEL:-doubao-seed-2.1-turbo}",
    env: [{ name: "ARK_API_KEY", description: "Volcengine Ark API key", required: true }, { name: "ARK_MODEL", description: "Coding Plan model name" }],
    notes: "OpenAI-compatible Coding Plan endpoint at /api/coding/v3.",
  },
};

export function listProviderPresets(): ProviderPresetSpec[] {
  return Object.values(PROVIDER_PRESETS);
}

export function isProviderPresetId(value: string): value is ProviderPresetId {
  return (PROVIDER_PRESET_IDS as readonly string[]).includes(value);
}
