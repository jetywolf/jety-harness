import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

async function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("doctor keeps stdout parseable when provider warnings are emitted", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "jety-cli-"));
  try {
    const source = JSON.parse(await readFile(path.resolve("examples/openai.config.json"), "utf8")) as Record<string, unknown>;
    source.dataDir = path.join(directory, "data");
    source.databasePath = path.join(directory, "data", "jety.sqlite");
    source.workspaceRoot = directory;
    source.skillDirectories = [];
    source.plugins = [];
    const config = path.join(directory, "config.json");
    await writeFile(config, `${JSON.stringify(source, null, 2)}\n`);

    const result = await run(process.execPath, [path.resolve("dist/src/cli/main.js"), "doctor", "--config", config], {
      ...process.env,
      OPENAI_API_KEY: "",
      NODE_NO_WARNINGS: "1",
    });
    assert.equal(result.code, 0, result.stderr);
    const body = JSON.parse(result.stdout) as { providersConfigured: string[]; providersLoaded: unknown[] };
    assert.deepEqual(body.providersConfigured, ["openai"]);
    assert.deepEqual(body.providersLoaded, []);
    assert.match(result.stderr, /Skipping provider because API key is missing/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("CLI failures keep stdout empty and report errors on stderr", async () => {
  const result = await run(process.execPath, [path.resolve("dist/src/cli/main.js"), "inspect", "nonsense", "--config", path.resolve("jety.config.json")], {
    ...process.env,
    NODE_NO_WARNINGS: "1",
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Error: inspect requires/);
});
