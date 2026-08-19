import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyProviderPreset, defaultRuntimeConfig, loadRuntimeConfig, validateConfig, writeDefaultConfig } from "../src/config/loader.js";
import { PROVIDER_PRESET_IDS, PROVIDER_PRESETS } from "../src/config/provider-presets.js";

test("provider presets validate and init templates generate", async () => {
  for (const preset of PROVIDER_PRESET_IDS) {
    const config = defaultRuntimeConfig("/tmp/jety-provider-test");
    applyProviderPreset(config, preset);
    assert.doesNotThrow(() => validateConfig(config), preset);
  }

  const temp = await mkdtemp(path.join(os.tmpdir(), "jety-init-"));
  try {
    for (const preset of PROVIDER_PRESET_IDS) {
      if (preset === "mock") continue;
      const file = path.join(temp, `${preset}.json`);
      await writeDefaultConfig(file, { provider: preset });
      const loaded = await loadRuntimeConfig(file);
      assert.doesNotThrow(() => validateConfig(loaded.config), preset);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("examples/providers configs validate with placeholder env", async () => {
  const touched = new Set<string>();
  const urlDefaults: Record<string, string> = {
    OLLAMA_BASE_URL: "http://127.0.0.1:11434/v1",
    AZURE_OPENAI_BASE_URL: "https://example.openai.azure.com/openai/v1",
    LOCAL_BASE_URL: "http://127.0.0.1:8000/v1",
  };
  const setEnv = (key: string, value: string) => { touched.add(key); process.env[key] = value; };
  try {
    for (const preset of Object.values(PROVIDER_PRESETS)) {
      for (const variable of preset.env) setEnv(variable.name, urlDefaults[variable.name] ?? "test-placeholder");
    }
    setEnv("LOCAL_API_KEY", "test");

    const directory = path.resolve("examples/providers");
    const files = (await readdir(directory)).filter((name) => name.endsWith(".config.json"));
    assert.ok(files.length >= PROVIDER_PRESET_IDS.length - 1);
    for (const file of files) {
      const loaded = await loadRuntimeConfig(path.join(directory, file));
      assert.doesNotThrow(() => validateConfig(loaded.config), file);
    }
  } finally {
    for (const key of touched) delete process.env[key];
  }
});

test("provider example generator output stays in sync", async () => {
  const file = path.resolve("examples/providers/openai.config.json");
  const json = JSON.parse(await readFile(file, "utf8"));
  assert.equal(json.providers[0]?.id, "openai");
  assert.match(json.agents[0]?.modelPolicy.candidates[0]?.model ?? "", /OPENAI_MODEL/);
});
