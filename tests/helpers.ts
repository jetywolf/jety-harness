import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ApprovalRequestRecord, RuntimeConfig } from "../src/types.js";
import { defaultRuntimeConfig } from "../src/config/loader.js";
import { createHarness, type JetyHarness } from "../src/bootstrap.js";
import { MockModelProvider, type MockModelHandler } from "../src/models/mock.js";

export async function testHarness(options: {
  modelHandler?: MockModelHandler;
  configure?: (config: RuntimeConfig) => void;
  approval?: (approval: ApprovalRequestRecord) => Promise<{ approved: boolean; resolvedBy: string; note?: string }>;
  loadPlugins?: boolean;
} = {}): Promise<{ harness: JetyHarness; root: string; close(): Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "jety-test-"));
  const config = defaultRuntimeConfig(root);
  config.dataDir = path.join(root, ".jety");
  config.databasePath = path.join(root, ".jety", "test.sqlite");
  config.workspaceRoot = root;
  config.skillDirectories = [];
  config.scheduler = { enabled: false, pollIntervalMs: 20, maxConcurrentJobs: 4, leaseMs: 5_000, misfireGraceMs: 30_000 };
  config.api = { host: "127.0.0.1", port: 0, corsOrigins: ["*"], requestBodyLimitBytes: 1_000_000, requestsPerMinute: 10_000 };
  options.configure?.(config);
  const harness = await createHarness(config, { connectMcp: false, loadPlugins: options.loadPlugins ?? false, ...(options.approval ? { terminalApprovalPrompt: options.approval } : {}) });
  if (options.modelHandler) harness.models.register(new MockModelProvider("mock", options.modelHandler), { replace: true });
  return { harness, root, async close() { await harness.close(); await rm(root, { recursive: true, force: true }); } };
}
