import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { PathSandbox, assertSafeRemoteUrl } from "../src/security/sandbox.js";

test("path sandbox blocks traversal and symlink escapes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "jety-sandbox-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "jety-outside-"));
  try {
    await mkdir(path.join(root, "safe")); await writeFile(path.join(root, "safe", "a.txt"), "ok"); await symlink(outside, path.join(root, "escape"));
    await symlink(path.join(root, "safe", "a.txt"), path.join(root, "file-link"));
    const sandbox = new PathSandbox(root);
    assert.equal(await sandbox.resolve("safe/a.txt"), path.join(root, "safe", "a.txt"));
    assert.equal(await sandbox.resolve("new/deep/file.txt", { allowMissing: true, write: true }), path.join(root, "new", "deep", "file.txt"));
    await assert.rejects(() => sandbox.resolve("../outside"), /escapes workspace/);
    await assert.rejects(() => sandbox.resolve("escape"), /symlink|escapes/i);
    await assert.rejects(() => sandbox.resolve("escape/new/file.txt", { allowMissing: true, write: true }), /ancestor|escapes/i);
    await assert.rejects(() => sandbox.resolve("file-link", { allowMissing: true, write: true }), /symbolic link/i);
  } finally { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
});

test("SSRF guard rejects loopback and private literals", async () => {
  await assert.rejects(() => assertSafeRemoteUrl(new URL("http://127.0.0.1/")), /private|reserved/i);
  await assert.rejects(() => assertSafeRemoteUrl(new URL("http://localhost/")), /private/i);
  await assert.rejects(() => assertSafeRemoteUrl(new URL("http://[::1]/")), /private|reserved/i);
  await assert.rejects(() => assertSafeRemoteUrl(new URL("http://[::ffff:127.0.0.1]/")), /private|reserved/i);
  await assert.rejects(() => assertSafeRemoteUrl(new URL("http://[fc00::1]/")), /private|reserved/i);
  await assert.doesNotReject(() => assertSafeRemoteUrl(new URL("https://[2606:4700:4700::1111]/")));
});
