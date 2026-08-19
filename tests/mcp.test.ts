import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { HttpMcpClient } from "../src/mcp/client.js";

async function startMcpServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params?: Record<string, unknown> };
    if (body.id === undefined) { response.writeHead(202); response.end(); return; }
    let result: unknown = {};
    if (body.method === "initialize") result = { protocolVersion: "2026-07-28", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } };
    else if (body.method === "tools/list") result = { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, annotations: { readOnlyHint: true, idempotentHint: true } }] };
    else if (body.method === "tools/call") result = { content: [{ type: "text", text: String(body.params?.arguments && (body.params.arguments as Record<string, unknown>).text) }], isError: false };
    else if (body.method === "resources/list") result = { resources: [{ uri: "test://one", name: "One" }] };
    else if (body.method === "resources/read") result = { contents: [{ uri: "test://one", text: "resource" }] };
    else if (body.method === "prompts/list") result = { prompts: [{ name: "hello" }] };
    else if (body.method === "prompts/get") result = { messages: [{ role: "user", content: { type: "text", text: "hello" } }] };
    response.writeHead(200, { "content-type": "application/json", "Mcp-Session-Id": "test-session" }); response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

test("MCP HTTP client negotiates, discovers, invokes tools, resources, and prompts", async () => {
  const server = await startMcpServer();
  const client = new HttpMcpClient({ id: "test", transport: "http", url: server.url, protocolVersion: "2026-07-28", enabled: true });
  try {
    await client.connect();
    assert.equal((await client.listTools())[0]?.name, "echo");
    assert.match(JSON.stringify(await client.callTool("echo", { text: "hi" })), /hi/);
    assert.equal((await client.listResources())[0]?.uri, "test://one");
    assert.match(JSON.stringify(await client.readResource("test://one")), /resource/);
    assert.equal((await client.listPrompts())[0]?.name, "hello");
    assert.match(JSON.stringify(await client.getPrompt("hello", {})), /hello/);
  } finally { await client.close(); await server.close(); }
});
