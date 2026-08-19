import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  HttpMcpClient,
  StdioMcpClient,
  __mcpTestUtils,
} from "../src/mcp/client.js";

interface RpcBody {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface CapturedRequest {
  httpMethod: string;
  headers: IncomingHttpHeaders;
  body?: RpcBody;
}

interface RpcReply {
  status?: number;
  headers?: Record<string, string>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  rawBody?: string;
  contentType?: string;
}

type RpcHandler = (request: CapturedRequest) => Promise<RpcReply> | RpcReply;

async function startRpcServer(handler: RpcHandler): Promise<{
  url: string;
  requests: CapturedRequest[];
  errors: Error[];
  close(): Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const errors: Error[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? JSON.parse(text) as RpcBody : undefined;
      const captured: CapturedRequest = {
        httpMethod: request.method ?? "GET",
        headers: request.headers,
        ...(body ? { body } : {}),
      };
      requests.push(captured);
      const reply = await handler(captured);
      const status = reply.status ?? (body?.id === undefined ? 202 : 200);
      const headers = {
        "content-type": reply.contentType ?? "application/json",
        ...(reply.headers ?? {}),
      };
      response.writeHead(status, headers);
      if (reply.rawBody !== undefined) response.end(reply.rawBody);
      else if (body?.id !== undefined) {
        response.end(JSON.stringify(reply.error
          ? { jsonrpc: "2.0", id: body.id, error: reply.error }
          : { jsonrpc: "2.0", id: body.id, result: reply.result ?? {} }));
      } else response.end();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
      if (!response.headersSent) response.writeHead(500, { "content-type": "text/plain" });
      response.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    errors,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

function assertModernEnvelope(request: CapturedRequest): void {
  assert.ok(request.body);
  assert.equal(request.headers["mcp-protocol-version"], "2026-07-28");
  assert.equal(request.headers["mcp-method"], request.body.method);
  assert.equal(request.headers["mcp-session-id"], undefined);
  const meta = request.body.params?._meta as Record<string, unknown> | undefined;
  assert.equal(meta?.["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
  assert.deepEqual(meta?.["io.modelcontextprotocol/clientInfo"], { name: "jety-harness", version: "0.1.0" });
  assert.deepEqual(meta?.["io.modelcontextprotocol/clientCapabilities"], {});
}

test("modern MCP HTTP is stateless, self-describing, and mirrors routing headers", async () => {
  const methods: string[] = [];
  const server = await startRpcServer((request) => {
    assertModernEnvelope(request);
    const body = request.body!;
    methods.push(body.method);
    switch (body.method) {
      case "server/discover":
        return {
          result: {
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {}, resources: {}, prompts: {} },
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "modern-test", version: "1.0.0" } },
          },
        };
      case "tools/list":
        return {
          result: {
            resultType: "complete",
            tools: [
              {
                name: "echo",
                description: "Echo input",
                inputSchema: {
                  type: "object",
                  properties: {
                    text: { type: "string" },
                    region: { type: "string", "x-mcp-header": "Region" },
                    nested: {
                      type: "object",
                      properties: { tenant: { type: "string", "x-mcp-header": "Tenant" } },
                    },
                  },
                  required: ["text", "region", "nested"],
                  additionalProperties: false,
                },
                annotations: { readOnlyHint: true, idempotentHint: true },
              },
              {
                name: "invalid-header-tool",
                inputSchema: {
                  type: "object",
                  properties: { region: { type: "string", "x-mcp-header": "not a token" } },
                },
              },
            ],
          },
        };
      case "tools/call": {
        assert.equal(request.headers["mcp-name"], "echo");
        assert.equal(request.headers["mcp-param-region"], "us-west1");
        assert.equal(
          request.headers["mcp-param-tenant"],
          `=?base64?${Buffer.from("東京", "utf8").toString("base64")}?=`,
        );
        const arguments_ = body.params?.arguments as Record<string, unknown>;
        return { result: { resultType: "complete", content: [{ type: "text", text: String(arguments_.text) }] } };
      }
      case "resources/list":
        return { result: { resultType: "complete", resources: [{ uri: "test://世界", name: "World" }] } };
      case "resources/read":
        assert.equal(request.headers["mcp-name"], __mcpTestUtils.encodeHeaderValue("test://世界"));
        return { result: { resultType: "complete", contents: [{ uri: "test://世界", text: "resource" }] } };
      case "prompts/list":
        return { result: { resultType: "complete", prompts: [{ name: "hello" }] } };
      case "prompts/get":
        assert.equal(request.headers["mcp-name"], "hello");
        return { result: { resultType: "complete", messages: [{ role: "user", content: { type: "text", text: "hello" } }] };
      default:
        return { status: 404, error: { code: -32601, message: `Unknown method ${body.method}` } };
    }
  });

  const client = new HttpMcpClient({
    id: "modern",
    transport: "http",
    url: server.url,
    protocolVersion: "2026-07-28",
    enabled: true,
  });
  try {
    await client.connect();
    assert.equal(client.connectionInfo?.era, "modern");
    assert.equal(client.connectionInfo?.serverInfo?.name, "modern-test");
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ["echo"]);
    assert.match(client.diagnostics.join("\n"), /invalid-header-tool/);
    assert.match(JSON.stringify(await client.callTool("echo", {
      text: "hi",
      region: "us-west1",
      nested: { tenant: "東京" },
    })), /hi/);
    assert.equal((await client.listResources())[0]?.uri, "test://世界");
    assert.match(JSON.stringify(await client.readResource("test://世界")), /resource/);
    assert.equal((await client.listPrompts())[0]?.name, "hello");
    assert.match(JSON.stringify(await client.getPrompt("hello", {})), /hello/);
    assert.equal(methods.includes("initialize"), false);
    assert.equal(methods.includes("notifications/initialized"), false);
    assert.equal(server.errors.length, 0, server.errors.map(String).join("\n"));
  } finally {
    await client.close();
    await server.close();
  }
  assert.equal(server.requests.some((request) => request.httpMethod === "DELETE"), false);
});

test("modern MCP refreshes tool schemas after header mismatch and completes MRTR", async () => {
  let listCount = 0;
  let callCount = 0;
  let resolverCount = 0;
  const server = await startRpcServer((request) => {
    assertModernEnvelope(request);
    const body = request.body!;
    if (body.method === "server/discover") {
      return { result: { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } };
    }
    if (body.method === "tools/list") {
      listCount += 1;
      return {
        result: {
          resultType: "complete",
          tools: [{
            name: "delete_items",
            inputSchema: {
              type: "object",
              properties: {
                region: listCount === 1
                  ? { type: "string" }
                  : { type: "string", "x-mcp-header": "Region" },
              },
              required: ["region"],
              additionalProperties: false,
            },
          }],
        },
      };
    }
    if (body.method === "tools/call") {
      callCount += 1;
      if (callCount === 1) {
        assert.equal(request.headers["mcp-param-region"], undefined);
        return { status: 400, error: { code: -32020, message: "Header mismatch" } };
      }
      assert.equal(request.headers["mcp-param-region"], "ap-southeast-1");
      if (callCount === 2) {
        return {
          result: {
            resultType: "input_required",
            inputRequests: { confirm: { type: "elicitation", message: "Continue?", schema: { type: "boolean" } } },
            requestState: "state-1",
          },
        };
      }
      assert.equal(body.params?.requestState, "state-1");
      assert.deepEqual(body.params?.inputResponses, { confirm: true });
      return { result: { resultType: "complete", content: [{ type: "text", text: "done" }] } };
    }
    return { status: 404, error: { code: -32601, message: "Unknown method" } };
  });

  const client = new HttpMcpClient({
    id: "modern-retry",
    transport: "http",
    url: server.url,
    protocolVersion: "2026-07-28",
    enabled: true,
  }, {
    inputResolver: async (context) => {
      resolverCount += 1;
      assert.equal(context.requestState, "state-1");
      assert.ok(context.inputRequests.confirm);
      return { confirm: true };
    },
  });
  try {
    await client.connect();
    await client.listTools();
    assert.match(JSON.stringify(await client.callTool("delete_items", { region: "ap-southeast-1" })), /done/);
    assert.equal(listCount, 2);
    assert.equal(callCount, 3);
    assert.equal(resolverCount, 1);
    assert.equal(server.errors.length, 0, server.errors.map(String).join("\n"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("legacy MCP HTTP keeps initialize, sessions, initialized notification, and DELETE close", async () => {
  const methods: string[] = [];
  let deleted = false;
  const server = await startRpcServer((request) => {
    if (request.httpMethod === "DELETE") {
      assert.equal(request.headers["mcp-session-id"], "legacy-session");
      deleted = true;
      return { status: 204 };
    }
    const body = request.body!;
    methods.push(body.method);
    assert.equal(request.headers["mcp-protocol-version"], "2025-11-25");
    if (body.method === "initialize") {
      assert.equal(request.headers["mcp-session-id"], undefined);
      assert.equal(body.params?.protocolVersion, "2025-11-25");
      return {
        headers: { "Mcp-Session-Id": "legacy-session" },
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "legacy-test", version: "1.0.0" },
        },
      };
    }
    assert.equal(request.headers["mcp-session-id"], "legacy-session");
    if (body.method === "notifications/initialized") return { status: 202 };
    if (body.method === "tools/list") {
      return { result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] } };
    }
    if (body.method === "tools/call") return { result: { content: [{ type: "text", text: "legacy" }] } };
    return { status: 404, error: { code: -32601, message: "Unknown method" } };
  });

  const client = new HttpMcpClient({
    id: "legacy",
    transport: "http",
    url: server.url,
    protocolVersion: "2025-11-25",
    enabled: true,
  });
  try {
    await client.connect();
    assert.equal(client.connectionInfo?.era, "legacy");
    assert.equal((await client.listTools())[0]?.name, "echo");
    assert.match(JSON.stringify(await client.callTool("echo", {})), /legacy/);
  } finally {
    await client.close();
    await server.close();
  }
  assert.deepEqual(methods.slice(0, 2), ["initialize", "notifications/initialized"]);
  assert.equal(deleted, true);
});

test("auto HTTP negotiation falls back only for a legacy-shaped discovery failure", async () => {
  const methods: string[] = [];
  const server = await startRpcServer((request) => {
    if (request.httpMethod === "DELETE") return { status: 204 };
    const body = request.body!;
    methods.push(body.method);
    if (body.method === "server/discover") {
      assertModernEnvelope(request);
      return { status: 404, rawBody: "legacy endpoint", contentType: "text/plain" };
    }
    if (body.method === "initialize") {
      return {
        headers: { "Mcp-Session-Id": "fallback-session" },
        result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } },
      };
    }
    if (body.method === "notifications/initialized") return { status: 202 };
    if (body.method === "tools/list") return { result: { tools: [] } };
    return { status: 404, error: { code: -32601, message: "Unknown" } };
  });
  const client = new HttpMcpClient({ id: "auto", transport: "http", url: server.url, enabled: true });
  try {
    await client.connect();
    assert.equal(client.connectionInfo?.era, "legacy");
    assert.deepEqual(await client.listTools(), []);
    assert.deepEqual(methods.slice(0, 3), ["server/discover", "initialize", "notifications/initialized"]);
    assert.equal(server.errors.length, 0, server.errors.map(String).join("\n"));
  } finally {
    await client.close();
    await server.close();
  }
});

test("auto HTTP negotiation does not downgrade on a recognized modern protocol error", async () => {
  const methods: string[] = [];
  const server = await startRpcServer((request) => {
    const body = request.body!;
    methods.push(body.method);
    return { status: 400, error: { code: -32022, message: "Unsupported protocol version" } };
  });
  const client = new HttpMcpClient({ id: "modern-error", transport: "http", url: server.url, enabled: true });
  try {
    await assert.rejects(client.connect(), /Unsupported protocol version/);
    assert.deepEqual(methods, ["server/discover"]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("modern MCP stdio uses server/discover and per-request metadata without initialize", async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "jety-mcp-modern-"));
  const script = path.join(temp, "server.mjs");
  await writeFile(script, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const request = JSON.parse(line);
  const meta = request.params?._meta;
  if (meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32022, message: "missing modern meta" } }) + "\n");
    continue;
  }
  let result = {};
  if (request.method === "server/discover") result = { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } };
  else if (request.method === "tools/list") result = { resultType: "complete", tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } }] };
  else if (request.method === "tools/call") result = { resultType: "complete", content: [{ type: "text", text: request.params.arguments.text }] };
  else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unknown" } }) + "\n");
    continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
}
`, "utf8");

  const client = new StdioMcpClient({
    id: "stdio-modern",
    transport: "stdio",
    command: process.execPath,
    args: [script],
    protocolVersion: "2026-07-28",
    enabled: true,
  });
  try {
    await client.connect();
    assert.equal(client.connectionInfo?.era, "modern");
    assert.equal((await client.listTools())[0]?.name, "echo");
    assert.match(JSON.stringify(await client.callTool("echo", { text: "stdio" })), /stdio/);
  } finally {
    await client.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test("x-mcp-header encoding preserves unsafe values and sentinel literals", () => {
  assert.equal(__mcpTestUtils.encodeHeaderValue("plain-ascii"), "plain-ascii");
  assert.equal(
    __mcpTestUtils.encodeHeaderValue(" padded "),
    `=?base64?${Buffer.from(" padded ", "utf8").toString("base64")}?=`,
  );
  assert.equal(
    __mcpTestUtils.encodeHeaderValue("=?base64?literal?="),
    `=?base64?${Buffer.from("=?base64?literal?=", "utf8").toString("base64")}?=`,
  );
});
