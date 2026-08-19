# Jety Harness

[English](README.md) | **简体中文**

面向 TypeScript / Node.js 的生产级、模型无关通用 Agent 运行时。

Jety Harness 实现的是**围绕推理模型的 harness（执行框架）**：指令层级、上下文组装、工具调用、权限门控、持久化记忆、多 Agent 委派、MCP、工作流、定时任务、持久化、恢复、流式 API、可观测性与评测。它不包含、也不模仿任何专有模型权重、隐藏提示词或私有思维链。

## 功能概览

- 带轮次、Token、成本、工具调用、委派深度与墙钟时间预算的有界 Agent 循环。
- Root / system / developer / skill / user 指令权威，以及对检索内容、工具产出的显式信任标记。
- 动态上下文构建：Token 预算、近期轮次保留、持久摘要、记忆检索、动态工具选择。
- OpenAI Responses、Anthropic Messages、OpenAI 兼容 Chat Completions，以及确定性 Mock 模型适配器。
- 模型路由：能力检查、重试、回退、熔断、用量与成本统计。
- 对工具输入/输出及结构化 Agent 输出做严格 JSON Schema 校验。
- 并行工具执行：超时、幂等重试、并发锁、结果上限、脱敏、注入信号与审计事件。
- 策略规则与持久化的人工审批（Human-in-the-loop）。
- 工作区沙箱、符号链接/路径穿越防护、命令白名单、抗 SSRF 的 HTTP 抓取工具。
- SQLite 持久化：会话、消息、运行、事件、记忆、审批、工作流检查点、调度任务。
- 混合记忆检索：SQLite FTS、可选向量嵌入、新近度、重要性、作用域、敏感度、键控 upsert、过期与遗忘。
- 多 Agent 委派：白名单、父子/根运行血缘、深度限制、取消传播、子结果回收。
- MCP Streamable HTTP 与 stdio 客户端：初始化协商、分页、工具、资源、提示词。
- DAG 工作流引擎：Agent 步骤、工具步骤、并行组、条件、Map、插值、检查点。
- 持久化的一次性 / 间隔 / UTC Cron 调度：租约、重叠策略、错过策略、退避重试、失败截止。
- REST、可恢复 SSE、OpenAI 风格聊天端点、CLI 聊天、运行检查、取消、审批解析、Prometheus 文本指标。
- 启动恢复：将遗留运行标记为 `interrupted`，而不是盲目重放可能已产生副作用的工具调用。
- 评测套件：文本、正则、JSON Schema、必需/禁止工具、成本、轮次、工具数、终态等断言。
- Skills、可信进程内插件、自定义 Provider / 工具，以及编程式扩展点。
- 严格 TypeScript 与完整集成测试。

## 环境要求

- Node.js **22.5 及以上**。
- 建议使用 npm 10+。
- 使用非 Mock Provider 时需要对应模型的 API Key。

框架刻意保持**零运行时 npm 依赖**，仅使用 Node 内置 HTTP、fetch、crypto、process、文件系统与 SQLite API。Node 22 下 `node:sqlite` 可能打印实验性警告；更高版本可能不再出现。

## 快速开始

```bash
npm install
npm run build
node dist/src/cli/main.js init jety.config.json --provider mock
node dist/src/cli/main.js run "检查这个工作区并总结其架构" --config jety.config.json
```

交互式聊天：

```bash
node dist/src/cli/main.js chat --config jety.config.json
```

HTTP 服务：

```bash
node dist/src/cli/main.js serve --config jety.config.json
```

调用示例：

```bash
curl -s http://127.0.0.1:4317/v1/runs \
  -H 'content-type: application/json' \
  -d '{"agentId":"general","message":"列出当前目录","wait":true}'
```

运行完整测试与评测：

```bash
npm run check
```

容器部署：

```bash
export JETY_API_TOKEN="$(openssl rand -hex 32)"
docker compose up --build
```

容器通过 Compose 监听 `127.0.0.1:4317`，状态持久化在 `jety-data` 卷，仓库挂载为 `/workspace`。

## 一键命令 `jety`

安装全局命令（只需一次）：

```bash
npm run install:cli
```

之后可在任意目录直接使用：

```bash
jety              # 交互聊天（默认 GLM 5.3 1M）
jety fast         # 快速模型（DeepSeek Flash）
jety run "你好"   # 单次任务
jety doctor       # 检查配置与 Provider
jety serve        # 启动 HTTP API
```

项目根目录的 `.env` 会自动加载（已在 `.gitignore` 中，不会提交到 Git）。

## 接入真实模型

查看支持的平台：

```bash
jety providers
```

生成配置或复制示例：

```bash
jety init jety.config.json --provider deepseek
cp examples/providers/gemini.config.json jety.config.json
```

完整说明见 [docs/PROVIDERS.zh-CN.md](docs/PROVIDERS.zh-CN.md)（OpenAI、Anthropic、Azure、Gemini、DeepSeek、月之暗面、智谱、Groq、OpenRouter、Ollama、SiliconFlow、火山方舟等）。

## 接入火山方舟 Coding Plan

已内置配置 `jety.volcengine.json`，使用 Anthropic 兼容接口：

- Base URL：`https://ark.cn-beijing.volces.com/api/coding/v1`
- 环境变量：`ANTHROPIC_AUTH_TOKEN`（方舟 API Key）

`.env` 示例：

```bash
ANTHROPIC_AUTH_TOKEN=你的方舟_API_Key
ARK_MODEL=glm-5.3[1m]
ARK_FAST_MODEL=deepseek-v4-flash
```

使用：

```bash
jety doctor --config jety.volcengine.json   # 或直接 jety doctor（wrapper 已指向该配置）
jety chat
jety fast
```

也可初始化火山配置模板：

```bash
node dist/src/cli/main.js init jety.volcengine.json --provider volcengine
```

## 接入真实模型

生成 OpenAI 配置：

```bash
node dist/src/cli/main.js init jety.openai.json --provider openai
export OPENAI_API_KEY='...'
export OPENAI_MODEL='your-model-id'
```

生成的文件是普通 JSON，将候选模型名改为你账户中实际可用的 ID 即可。Anthropic 与 OpenAI 兼容本地服务也有对应模板。

路由候选可指定成本与能力：

```json
{
  "providerId": "openai",
  "model": "${OPENAI_MODEL:-gpt-5}",
  "priority": 0,
  "inputCostPerMillion": 0,
  "outputCostPerMillion": 0,
  "requiredCapabilities": {
    "tools": true,
    "jsonSchema": true,
    "streaming": true
  }
}
```

## 架构

```mermaid
flowchart TD
  Client[CLI / REST / SSE / SDK] --> Runtime[Agent Runtime]
  Runtime --> Context[Context Assembler]
  Context --> Store[(SQLite Store)]
  Context --> Memory[Hybrid Memory]
  Context --> Skills[Skill Registry]
  Context --> Tools[Dynamic Tool Selector]
  Runtime --> Router[Model Router]
  Router --> OA[OpenAI Responses]
  Router --> AN[Anthropic Messages]
  Router --> OC[OpenAI-compatible]
  Router --> Mock[Mock Provider]
  Runtime --> Executor[Tool Executor]
  Executor --> Policy[Policy + Approval]
  Executor --> Builtins[Sandboxed Built-ins]
  Executor --> MCP[MCP Servers]
  Executor --> Plugins[Trusted Plugins]
  Runtime --> Events[Durable Event Bus]
  Events --> Store
  Events --> SSE[SSE Subscribers]
  Events --> Metrics[Prometheus Metrics]
  Runtime --> Delegation[Child Agents]
  Scheduler[Durable Scheduler] --> Runtime
  Workflows[DAG Workflows] --> Runtime
  Workflows --> Executor
  Evals[Evaluation Runner] --> Runtime
```

核心执行顺序：

1. 持久化用户消息、会话与排队中的运行。
2. 解析 Agent 定义，校验父/委派约束。
3. 按权威顺序组装指令、作用域记忆、Skills、近期对话、摘要与有界工具集。
4. 将模型请求路由到第一个健康且能力匹配的候选。
5. 持久化助手回复与工具调用。
6. 拒绝调用本轮未暴露的工具。
7. 校验参数、评估策略、必要时等待审批、执行工具、净化结果，并以 `untrusted` 持久化工具消息。
8. 重复直至终态回答或触达硬预算。
9. 校验结构化输出、持久化终态、发出完整 trace，并在启用时整合记忆。

详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 核心概念

### Agent 定义

Agent 是策略与能力集合，不是模型实例。它拥有：

- 有序指令（directives）；
- 模型路由；
- 可见工具的 glob 模式；
- Skills 与允许的子 Agent；
- 记忆行为；
- 上下文策略；
- 执行预算；
- 可选输出 Schema。

### 信任与权威

指令权威与内容信任分开建模。

- Root / system / developer / skill / user 指令可以指导模型。
- 工具输出、网页、文件、记忆、MCP 资源均视为数据。
- 工具结果消息即使工具本身可信，也标记为 `untrusted`。
- 检索到的记忆会被说明可能过时，优先级低于当前对话。

这不能消除提示词注入，但能在模型之外建立可执行边界，并使可疑内容可审计。

### 工具

每个工具声明：

- 严格输入与可选输出 Schema；
- 风险与副作用类别；
- 只读与幂等标志；
- 审批模式；
- 超时、重试、并发与输出大小控制；
- 标签与 Provider 元数据。

工具仅当已注册、被选中进入当前上下文、匹配 Agent 模式、通过策略且（如需）已审批时才可用。

### 记忆

记忆作用域：`global`、`user`、`workspace`、`session`。检索结合词法、可选语义、新近度与重要性。除非 Agent 显式允许，否则排除敏感/秘密记忆。带键记录 upsert，避免无限重复。

### 多 Agent 委派

父 Agent 只能委派给 `delegateAgentIds` 中的 ID。子运行记录 `parentRunId`、`rootRunId`、`delegationDepth`。父取消通过工具执行信号传播。委派本身是工具，因此可观测且受策略控制。

### 恢复语义

进程重启后，`queued` / `running` / `waiting_approval` 的运行会被标记为 `interrupted`；待处理审批过期。运行时**不会**自动重放工具调用，因为真实副作用可能已发生。调用方可显式恢复中断运行；恢复提示会要求模型在重复操作前核实先前副作用。

## 内置工具

标准注册表包括：

- `time.now`
- 安全算术
- 工作区 list / stat / read / search / write / patch
- 无 Shell 的白名单进程执行
- 抗 SSRF 的有界 HTTP fetch
- 可选 SearXNG 搜索
- 记忆 search / remember / forget
- 子 Agent 委派工具
- 动态导入的 MCP 工具 / 资源 / 提示词

写入与外部 consequential 工具默认走策略与审批。

## CLI

```text
jety init [file] [--provider openai|anthropic|azure|gemini|deepseek|moonshot|zhipu|groq|openrouter|ollama|siliconflow|volcengine|volcengine-openai|compatible|mock]
jety providers [--json]
jety run <message> [--agent general] [--config file] [--json]
jety chat [--agent general] [--config file]
jety serve [--config file]
jety doctor [--config file]
jety eval <suite.json> [--config file] [--out report.json] [--json]
jety inspect run|session|events|approvals <id> [--config file]
```

## HTTP API

主要路由：

- `GET /health`
- `GET /metrics`
- `GET /v1/agents`、`/v1/tools`、`/v1/skills`
- `POST /v1/runs`
- `GET /v1/runs/:id`
- `GET /v1/runs/:id/events`（可恢复 SSE 序列 ID）
- `POST /v1/runs/:id/cancel`
- `POST /v1/runs/:id/resume`
- `GET /v1/approvals`
- `POST /v1/approvals/:id`
- `/v1/schedules` 下的 CRUD 与手动触发
- `GET /v1/memory/search`
- `POST /v1/chat/completions`

详见 [docs/API.md](docs/API.md)。

## 目录结构

```text
src/
  agents/          运行循环、注册表、委派
  config/          默认值、环境变量插值、校验
  context/         Token 估算、工具选择、压缩、组装
  evals/           回归/评测运行器
  events/          持久事件总线与流式订阅
  mcp/             Streamable HTTP 与 stdio 客户端
  memory/          抽取、混合检索、整合
  models/          Provider 适配器与路由
  observability/   Prometheus 格式指标
  persistence/     SQLite 存储与重启恢复
  plugins/         可信扩展宿主
  scheduler/       Cron 解析、持久任务存储、调度器
  schema/          严格 JSON Schema 校验
  security/        策略、脱敏、工作区与网络安全
  server/          HTTP、SSE、OpenAI 风格 API
  skills/          Skill 发现与激活
  tools/           注册表、审批、执行、内置工具
  workflows/       DAG 编排
  util/            异步、错误、ID、JSON、文本、日志
```

## 扩展示例

```ts
import type { JetyHarness } from "jety-harness";

export function registerCompanyTools(harness: JetyHarness): void {
  harness.tools.register({
    name: "company.lookup",
    description: "Look up a company record by id.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", minLength: 1 } },
      required: ["id"],
      additionalProperties: false
    },
    outputSchema: {
      type: "object",
      properties: { id: { type: "string" }, name: { type: "string" } },
      required: ["id", "name"],
      additionalProperties: false
    },
    tags: ["company", "lookup"],
    risk: "low",
    sideEffect: "network_read",
    readOnly: true,
    idempotent: true,
    requiresApproval: "policy",
    timeoutMs: 15_000,
    maxRetries: 2,
    maxResultBytes: 100_000
  }, async ({ id }, context) => {
    context.signal.throwIfAborted();
    return { id: String(id), name: "Example Corp" };
  });
}
```

更多示例见 [docs/EXTENDING.md](docs/EXTENDING.md) 与 `examples/`。

## 安全边界

Jety Harness 提供控制层，不是 OS 级虚拟机监控程序。

- 工作区工具限制在配置的工作区内，防御穿越与符号链接逃逸。
- 进程工具不调用 Shell，仅允许配置的可执行文件。
- HTTP fetch 解析 DNS 并阻断 loopback、链路本地、私有、元数据等不安全目标（含重定向复检）。
- 密钥通过 `getSecret` 传递，不会自动进入提示词；已知值会从工具 trace 中脱敏。
- 插件在宿主 Node 进程内执行，必须可信。
- MCP 服务器是外部主体；其注解仅用于策略参考，不可盲信。
- 内置 Bearer Token 适合单一可信操作者，不足以单独支撑公开多租户 SaaS。
- SQLite 是附带的单节点持久化实现；水平扩展需替换存储、事件传输、审批代理与调度协调。

对外暴露服务前请阅读 [docs/SECURITY.md](docs/SECURITY.md)。

## 运维

- 使用 SQLite 在线备份或协调 checkpoint 后备份数据库。
- 将 `.jety/` 放在持久存储上。
- 在反向代理层启用 TLS 与更强的身份认证。
- 将 `/metrics` 导出到 Prometheus 兼容采集器。
- 对插件与 stdio MCP 命令维护显式白名单。
- 将中断运行视为恢复前需人工审查。

详见 [docs/OPERATIONS.md](docs/OPERATIONS.md)。

## 验证状态

内置套件覆盖：运行时工具循环、未暴露工具拒绝、持久审批、记忆、严格 Schema、文件系统/网络沙箱、MCP 协商与调用、HTTP/SSE API、恢复、工作流、调度、重叠/错过语义、配置校验与评测。

请在本地运行 `npm run check` 获取权威的构建、集成测试、评测与包导出结果。

## 许可证

MIT。
