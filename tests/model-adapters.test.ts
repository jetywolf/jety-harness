import assert from "node:assert/strict";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import test from "node:test";
import { AnthropicProvider } from "../src/models/anthropic.js";
import { OpenAICompatibleProvider } from "../src/models/openai-compatible.js";
import { OpenAIResponsesProvider } from "../src/models/openai-responses.js";
import type { JsonObject, ModelRequest, ModelResponse, ModelStreamEvent } from "../src/types.js";

async function readJson(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject;
}

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void,
  operation: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch((error: unknown) => {
      response.statusCode = 500;
      response.end(error instanceof Error ? error.stack : String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await operation(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    runId: "run_1",
    sessionId: "session_1",
    model: "test-model",
    directives: [{ id: "system", authority: "system", source: "test", text: "Be exact." }],
    messages: [{
      id: "msg_1",
      sessionId: "session_1",
      role: "user",
      parts: [{ type: "text", text: "Use a tool.", trust: "user" }],
      createdAt: "2026-08-19T00:00:00.000Z",
    }],
    tools: [{
      name: "math.evaluate",
      description: "Evaluate arithmetic.",
      inputSchema: {
        type: "object",
        properties: { expression: { type: "string" } },
        required: ["expression"],
        additionalProperties: false,
      },
      strict: true,
    }],
    toolChoice: "auto",
    maxOutputTokens: 256,
    parallelToolCalls: true,
    metadata: { userId: "user_1" },
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<{ events: ModelStreamEvent[]; response: ModelResponse }> {
  const events: ModelStreamEvent[] = [];
  let response: ModelResponse | undefined;
  for await (const event of stream) {
    events.push(event);
    if (event.type === "response_completed") response = event.response;
    if (event.type === "response_error") throw event.error;
  }
  assert.ok(response);
  return { events, response };
}

test("OpenAI Responses adapter serializes strict tools and parses function calls", async () => {
  await withServer(async (incoming, outgoing) => {
    assert.equal(incoming.url, "/responses");
    assert.equal(incoming.headers.authorization, "Bearer secret-openai");
    const body = await readJson(incoming);
    assert.equal(body.model, "test-model");
    assert.match(String(body.instructions), /Be exact/);
    assert.equal((body.tools as JsonObject[])[0]?.strict, true);
    assert.equal((body.input as JsonObject[])[0]?.role, "user");
    outgoing.setHeader("content-type", "application/json");
    outgoing.end(JSON.stringify({
      id: "resp_1",
      model: "test-model",
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "Checking." }] },
        { type: "function_call", call_id: "call_1", name: "math.evaluate", arguments: "{\"expression\":\"1+1\"}" },
      ],
      usage: { input_tokens: 11, output_tokens: 4, total_tokens: 15 },
    }));
  }, async (baseUrl) => {
    const provider = new OpenAIResponsesProvider("openai", { apiKey: "secret-openai", baseUrl });
    const response = await provider.generate(request());
    assert.equal(response.text, "Checking.");
    assert.deepEqual(response.toolCalls, [{ callId: "call_1", name: "math.evaluate", arguments: { expression: "1+1" } }]);
    assert.equal(response.stopReason, "tool_calls");
    assert.equal(response.usage.totalTokens, 15);
  });
});

test("Anthropic adapter maps directives, tool choice, usage, and tool use blocks", async () => {
  await withServer(async (incoming, outgoing) => {
    assert.equal(incoming.url, "/messages");
    assert.equal(incoming.headers["x-api-key"], "secret-anthropic");
    assert.equal(incoming.headers["anthropic-version"], "2023-06-01");
    const body = await readJson(incoming);
    assert.match(String(body.system), /Be exact/);
    assert.deepEqual(body.tool_choice, { type: "auto", disable_parallel_tool_use: false });
    assert.equal((body.messages as JsonObject[])[0]?.role, "user");
    outgoing.setHeader("content-type", "application/json");
    outgoing.end(JSON.stringify({
      id: "msg_1",
      model: "claude-test",
      stop_reason: "tool_use",
      content: [
        { type: "text", text: "I will calculate." },
        { type: "tool_use", id: "toolu_1", name: "math.evaluate", input: { expression: "2*3" } },
      ],
      usage: { input_tokens: 13, output_tokens: 7, cache_read_input_tokens: 5 },
    }));
  }, async (baseUrl) => {
    const provider = new AnthropicProvider("anthropic", { apiKey: "secret-anthropic", baseUrl });
    const response = await provider.generate(request({ model: "claude-test" }));
    assert.equal(response.text, "I will calculate.");
    assert.deepEqual(response.toolCalls, [{ callId: "toolu_1", name: "math.evaluate", arguments: { expression: "2*3" } }]);
    assert.equal(response.usage.inputTokens, 13);
    assert.equal(response.usage.cachedInputTokens, 5);
  });
});

test("OpenAI-compatible streaming adapter aggregates text, tool arguments, and usage", async () => {
  await withServer(async (incoming, outgoing) => {
    assert.equal(incoming.url, "/v1/chat/completions");
    assert.equal(incoming.headers.authorization, "Bearer local-key");
    const body = await readJson(incoming);
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    outgoing.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (value: unknown): void => { outgoing.write(`data: ${JSON.stringify(value)}\n\n`); };
    send({ id: "chatcmpl_1", choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }] });
    send({ id: "chatcmpl_1", choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] });
    send({ id: "chatcmpl_1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "math.evaluate", arguments: "{\"expression\":" } }] }, finish_reason: null }] });
    send({ id: "chatcmpl_1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"4+5\"}" } }] }, finish_reason: "tool_calls" }] });
    send({ id: "chatcmpl_1", choices: [], usage: { prompt_tokens: 21, completion_tokens: 8, total_tokens: 29 } });
    outgoing.end("data: [DONE]\n\n");
  }, async (baseUrl) => {
    const provider = new OpenAICompatibleProvider("local", { apiKey: "local-key", baseUrl: `${baseUrl}/v1` });
    const result = await collect(provider.stream(request()));
    assert.equal(result.response.text, "Hello");
    assert.deepEqual(result.response.toolCalls, [{ callId: "call_9", name: "math.evaluate", arguments: { expression: "4+5" } }]);
    assert.equal(result.response.usage.totalTokens, 29);
    assert.ok(result.events.some((event) => event.type === "tool_call_started"));
    assert.ok(result.events.filter((event) => event.type === "text_delta").length >= 2);
  });
});
