import type { ModelCapabilities, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "../types.js";
import { id } from "../util/ids.js";

export type MockModelHandler = (request: ModelRequest, callIndex: number) => Promise<ModelResponse> | ModelResponse;

export class MockModelProvider implements ModelProvider {
  readonly capabilities: ModelCapabilities = { tools: true, parallelTools: true, vision: true, files: true, jsonSchema: true, reasoning: true, streaming: true, embeddings: true };
  #calls = 0;

  constructor(readonly id = "mock", private readonly handler?: MockModelHandler) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.#calls++;
    if (this.handler) return this.handler(request, index);
    const last = [...request.messages].reverse().find((message) => message.role === "user");
    const text = last?.parts.find((part) => part.type === "text");
    return { id: id("mockresp"), provider: this.id, model: request.model, text: text?.type === "text" ? `Echo: ${text.text}` : "Echo", toolCalls: [], stopReason: "stop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    yield { type: "response_started", responseId: response.id };
    for (const chunk of response.text.match(/.{1,24}/gs) ?? []) yield { type: "text_delta", delta: chunk };
    for (const call of response.toolCalls) {
      yield { type: "tool_call_started", callId: call.callId, name: call.name };
      yield { type: "tool_call_arguments_delta", callId: call.callId, delta: JSON.stringify(call.arguments) };
    }
    yield { type: "response_completed", response };
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vector = Array.from({ length: 32 }, () => 0);
      for (let index = 0; index < text.length; index += 1) vector[index % vector.length]! += text.charCodeAt(index) / 65_535;
      const norm = Math.sqrt(vector.reduce((sum, item) => sum + item * item, 0)) || 1;
      return vector.map((item) => item / norm);
    });
  }
}
