#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProviderPreset, defaultRuntimeConfig, validateConfig } from "../dist/src/config/loader.js";
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS } from "../dist/src/config/provider-presets.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "examples", "providers");

function seedProviderEnv() {
  const touched = new Set();
  const urlDefaults = {
    OLLAMA_BASE_URL: "http://127.0.0.1:11434/v1",
    AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com/openai/v1",
    LOCAL_BASE_URL: "http://127.0.0.1:8000/v1",
  };
  const setEnv = (key, value) => { touched.add(key); process.env[key] = value; };
  for (const preset of Object.values(PROVIDER_PRESETS)) {
    for (const variable of preset.env) setEnv(variable.name, urlDefaults[variable.name] ?? "example-placeholder");
  }
  return () => { for (const key of touched) delete process.env[key]; };
}

const shared = {
  policies: [
    { id: "allow-safe-reads", priority: 100, effect: "allow", sideEffects: ["none", "local_read", "network_read"], risks: ["low", "medium"], reason: "Allow bounded read-only operations" },
    { id: "ask-writes", priority: 50, effect: "ask", sideEffects: ["local_write", "network_write", "external_irreversible"], reason: "Consequential writes require explicit approval" },
  ],
  mcpServers: [],
  skillDirectories: ["../../examples/skills"],
  plugins: [],
  secrets: {},
  scheduler: { enabled: false, pollIntervalMs: 1000, maxConcurrentJobs: 1, leaseMs: 3600000, misfireGraceMs: 30000 },
  logging: { level: "info", json: false, redactKeys: ["authorization", "apiKey", "token", "secret", "password", "cookie"] },
};

const restoreEnv = seedProviderEnv();
await mkdir(outDir, { recursive: true });

try {
  for (const preset of PROVIDER_PRESET_IDS) {
    if (preset === "mock") continue;
    const config = defaultRuntimeConfig(outDir);
    applyProviderPreset(config, preset);
    const portable = {
      $schema: "../../schema/jety-config.schema.json",
      dataDir: "../../.jety-providers",
      databasePath: `../../.jety-providers/${preset}.sqlite`,
      workspaceRoot: "../..",
      api: { host: "127.0.0.1", port: 4317, corsOrigins: ["http://localhost:3000"], requestBodyLimitBytes: 10_000_000, requestsPerMinute: 120 },
      providers: config.providers,
      agents: config.agents,
      ...shared,
    };
    validateConfig(portable);
    const filename = path.join(outDir, `${preset}.config.json`);
    await writeFile(filename, `${JSON.stringify(portable, null, 2)}\n`);
    console.log("wrote", path.relative(root, filename));
  }
} finally {
  restoreEnv();
}
