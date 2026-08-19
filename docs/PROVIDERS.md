# Provider integrations

Jety Harness ships three model transports:

| Transport | Used for |
|---|---|
| `openai-responses` | OpenAI Responses API, Azure OpenAI v1 endpoint |
| `anthropic` | Anthropic Messages API, Volcengine Ark Coding Plan (Anthropic-compatible) |
| `openai-compatible` | DeepSeek, Moonshot/Kimi, Zhipu, Gemini, Groq, OpenRouter, Ollama, SiliconFlow, Volcengine `/api/coding/v3`, and other Chat Completions servers |

## Quick setup

List built-in presets:

```bash
jety providers
jety providers --json
```

Generate a starter config:

```bash
jety init jety.config.json --provider openai
jety init jety.volcengine.json --provider volcengine
```

Copy a full example from `examples/providers/`:

```bash
cp examples/providers/deepseek.config.json jety.config.json
```

Set the environment variables shown by `jety providers`, then verify:

```bash
jety doctor --config jety.config.json
jety run "hello" --config jety.config.json
```

## Preset reference

| Preset | Protocol | Example config | Required env |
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
| `ollama` | openai-compatible | `examples/providers/ollama.config.json` | _(optional)_ `OLLAMA_BASE_URL` |
| `siliconflow` | openai-compatible | `examples/providers/siliconflow.config.json` | `SILICONFLOW_API_KEY` |
| `volcengine` | anthropic | `examples/providers/volcengine.config.json` | `ANTHROPIC_AUTH_TOKEN` |
| `volcengine-openai` | openai-compatible | `examples/providers/volcengine-openai.config.json` | `ARK_API_KEY` |
| `compatible` | openai-compatible | `examples/providers/compatible.config.json` | `LOCAL_BASE_URL`, optional `LOCAL_API_KEY` |

Model ids are controlled with `${PROVIDER_MODEL:-default}` interpolation in each example file.

## Notes by platform

### OpenAI

Native Responses adapter. Supports tools, streaming, JSON schema outputs, and optional `organization` / `project` fields in config.

### Anthropic

Native Messages adapter. Supports tools, vision, streaming, and reasoning-style models.

### Azure OpenAI

Use the resource **v1-compatible** base URL, for example:

```bash
export AZURE_OPENAI_BASE_URL="https://YOUR-RESOURCE.openai.azure.com/openai/v1"
export AZURE_OPENAI_API_KEY="..."
export AZURE_OPENAI_MODEL="gpt-4o"
```

### Google Gemini

Gemini exposes an OpenAI-compatible surface at `https://generativelanguage.googleapis.com/v1beta/openai`.

### DeepSeek / Moonshot / Zhipu / Groq / OpenRouter / SiliconFlow

Standard Chat Completions JSON + SSE. Tool support depends on the upstream model.

### Ollama

Local OpenAI-compatible server, default `http://127.0.0.1:11434/v1`. No API key is required unless you configured one.

```bash
ollama pull llama3.2
jety init jety.config.json --provider ollama
jety chat --config jety.config.json
```

### Volcengine Ark Coding Plan

Two supported surfaces:

1. **Anthropic-compatible** (`volcengine`): `https://ark.cn-beijing.volces.com/api/coding/v1`
2. **OpenAI-compatible** (`volcengine-openai`): `https://ark.cn-beijing.volces.com/api/coding/v3`

Use Coding Plan quota endpoints. Avoid `https://ark.cn-beijing.volces.com/api/v3` for Coding Plan billing.

1M context models use the `[1m]` suffix, for example `glm-5.3[1m]`.

## Multi-provider routing

To fall back across providers, declare multiple `providers` and add several entries to an agent's `modelPolicy.candidates` array with different `priority` values. See [CONFIGURATION.md](CONFIGURATION.md) and `examples/multi-agent.config.json`.

## Custom servers

For any other OpenAI-compatible gateway:

```bash
jety init jety.config.json --provider compatible
```

Then set:

```bash
export LOCAL_BASE_URL="https://your-gateway.example/v1"
export LOCAL_API_KEY="optional"
export LOCAL_MODEL="your-model"
```

See also [CONFIGURATION.md](CONFIGURATION.md).
