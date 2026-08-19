# 模型平台接入

[English](PROVIDERS.md) | **简体中文**

Jety Harness 提供三种模型传输层：

| 传输层 | 适用场景 |
|---|---|
| `openai-responses` | OpenAI Responses API、Azure OpenAI v1 端点 |
| `anthropic` | Anthropic Messages API、火山方舟 Coding Plan（Anthropic 兼容） |
| `openai-compatible` | DeepSeek、月之暗面/Kimi、智谱、Gemini、Groq、OpenRouter、Ollama、SiliconFlow、火山 `/api/coding/v3` 等 Chat Completions 服务 |

## 快速接入

查看内置预设：

```bash
jety providers
jety providers --json
```

生成 starter 配置：

```bash
jety init jety.config.json --provider openai
jety init jety.volcengine.json --provider volcengine
jety init jety.config.json --provider deepseek
```

或直接复制完整示例：

```bash
cp examples/providers/deepseek.config.json jety.config.json
```

按 `jety providers` 提示设置环境变量后验证：

```bash
jety doctor --config jety.config.json
jety run "你好" --config jety.config.json
jety chat --config jety.config.json
```

## 预设一览

| 预设 | 协议 | 示例配置 | 必需环境变量 |
|---|---|---|---|
| `openai` | openai-responses | `examples/providers/openai.config.json` | `OPENAI_API_KEY` |
| `anthropic` | anthropic | `examples/providers/anthropic.config.json` | `ANTHROPIC_API_KEY` |
| `azure` | openai-responses | `examples/providers/azure.config.json` | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_BASE_URL` |
| `gemini` | openai-compatible | `examples/providers/gemini.config.json` | `GEMINI_API_KEY` |
| `deepseek` | openai-compatible | `examples/providers/deepseek.config.json` | `DEEPSEEK_API_KEY` |
| `moonshot` | openai-compatible | `examples/providers/moonshot.config.json` | `MOONSHOT_API_KEY` |
| `zhipu` | openai-compatible | `examples/providers/zhipu.config.json` | `ZHIPU_API_KEY` |
| `groq` | openai-compatible | `examples/providers/groq.config.json` | `GROQ_API_KEY` |
| `openrouter` | openai-compatible | `examples/providers/openrouter.config.json` | `OPENROUTER_API_KEY` |
| `ollama` | openai-compatible | `examples/providers/ollama.config.json` | 可选 `OLLAMA_BASE_URL` |
| `siliconflow` | openai-compatible | `examples/providers/siliconflow.config.json` | `SILICONFLOW_API_KEY` |
| `volcengine` | anthropic | `examples/providers/volcengine.config.json` | `ANTHROPIC_AUTH_TOKEN` |
| `volcengine-openai` | openai-compatible | `examples/providers/volcengine-openai.config.json` | `ARK_API_KEY` |
| `compatible` | openai-compatible | `examples/providers/compatible.config.json` | `LOCAL_BASE_URL`，可选 `LOCAL_API_KEY` |

各示例文件中的 `${XXX_MODEL:-default}` 用于指定默认模型名。

## 平台说明

### OpenAI

原生 Responses 适配器，支持工具、流式、JSON Schema 输出。

### Anthropic Claude

原生 Messages 适配器，支持工具、视觉、流式。

### Azure OpenAI

使用资源 **v1 兼容** 端点，例如：

```bash
export AZURE_OPENAI_BASE_URL="https://YOUR-RESOURCE.openai.azure.com/openai/v1"
export AZURE_OPENAI_API_KEY="..."
export AZURE_OPENAI_MODEL="gpt-4o"
```

### Google Gemini

OpenAI 兼容端点：`https://generativelanguage.googleapis.com/v1beta/openai`

### DeepSeek / 月之暗面 / 智谱 / Groq / OpenRouter / SiliconFlow

标准 Chat Completions + SSE。是否支持工具取决于上游模型。

### Ollama（本地）

默认 `http://127.0.0.1:11434/v1`，通常无需 API Key。

```bash
ollama pull llama3.2
jety init jety.config.json --provider ollama
jety chat
```

### 火山方舟 Coding Plan

两种接入面：

1. **Anthropic 兼容**（`volcengine`）：`https://ark.cn-beijing.volces.com/api/coding/v1`
2. **OpenAI 兼容**（`volcengine-openai`）：`https://ark.cn-beijing.volces.com/api/coding/v3`

请使用 Coding Plan 配额端点，不要用 `https://ark.cn-beijing.volces.com/api/v3` 计费。

1M 上下文模型加 `[1m]` 后缀，如 `glm-5.3[1m]`。

## 多 Provider 路由

在配置中声明多个 `providers`，并在 Agent 的 `modelPolicy.candidates` 里按 `priority` 排列 fallback。参考 [CONFIGURATION.md](CONFIGURATION.md) 与 `examples/multi-agent.config.json`。

## 自定义网关

```bash
jety init jety.config.json --provider compatible
export LOCAL_BASE_URL="https://your-gateway.example/v1"
export LOCAL_MODEL="your-model"
```

更多字段说明见 [CONFIGURATION.md](CONFIGURATION.md)。
