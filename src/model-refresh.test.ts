import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverOpenAIModels } from "./discovery";
import { appendDiscoveredModels, refreshProviderModels, registerModelRefresh } from "./model-refresh";
import { readConfig, writeConfig } from "./models-config";
import type { ProviderConfig } from "./types";

await test("live model refresh", async (t) => {
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-model-refresh-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  let status = 200;
  let payload: unknown = { data: [] };
  let onRequest: (() => void) | undefined;
  const server = createServer((req, res) => {
    assert.equal(req.url, "/v1/models");
    assert.equal(req.headers.authorization, "Bearer fixture-key");
    assert.equal(req.headers["x-catalog"], "fixture");
    onRequest?.();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const provider: ProviderConfig = {
    baseUrl: `http://127.0.0.1:${address.port}/v1/`,
    api: "openai-responses",
    autoDiscoverModels: true,
    models: [{ id: "codex/gpt-6.1-sol", contextWindow: 999999, compat: { supportsStore: false } }],
  };
  let registrations = 0;
  const pi = { registerProvider: () => { registrations++; }, unregisterProvider: () => {} } as any;
  const notices: string[] = [];
  const ctx = {
    ui: { notify: (message: string) => notices.push(message) },
    modelRegistry: {
      getProviderAuth: async () => ({ auth: { apiKey: "fixture-key", headers: { "X-Catalog": "fixture" } } }),
    },
  } as any;
  const seed = () => writeConfig({ providers: { magpie: structuredClone(provider), other: { ...provider, autoDiscoverModels: false } } });
  const live = () => ({ data: [
    { id: "codex/gpt-6.1-sol", context_window: 1 },
    { id: "codex/gpt-6.2-sol", context_length: 872000, max_output_tokens: 128000, reasoning: true },
    { id: "codex/gpt-6.3-astra", context_window: 872000, max_output_tokens: 128000, reasoning: true },
    { id: "codex/gpt-6.3-astra" },
  ] });
  try {
    await t.test("adds new prefixed IDs and authoritative limits, retaining every existing setting", async () => {
      seed(); payload = live();
      const before = readConfig();
      assert.equal(await refreshProviderModels(pi, ctx, "magpie"), 2);
      const after = readConfig();
      assert.deepEqual(after.providers.magpie.models[0], before.providers.magpie.models[0]);
      assert.deepEqual(after.providers.other, before.providers.other);
      const added = after.providers.magpie.models.find((m) => m.id === "codex/gpt-6.2-sol")!;
      assert.equal(added.contextWindow, 872000);
      assert.equal(added.maxTokens, 128000);
      assert.equal(added.reasoning, true);
      assert.ok(!("suggestedBy" in added));
      assert.ok(registrations > 0);
      const saved = fs.readFileSync(path.join(dir, "models.json"), "utf8");
      assert.equal(await refreshProviderModels(pi, ctx, "magpie"), 0);
      assert.equal(fs.readFileSync(path.join(dir, "models.json"), "utf8"), saved);
    });
    await t.test("HTTP failure, malformed and empty catalogs never remove saved models", async () => {
      const before = fs.readFileSync(path.join(dir, "models.json"), "utf8");
      status = 401;
      await assert.rejects(refreshProviderModels(pi, ctx, "magpie"), /HTTP 401/);
      status = 200; payload = { unexpected: [] };
      await assert.rejects(refreshProviderModels(pi, ctx, "magpie"), /expected a data array/);
      payload = { data: [] };
      assert.equal(await refreshProviderModels(pi, ctx, "magpie"), 0);
      assert.equal(fs.readFileSync(path.join(dir, "models.json"), "utf8"), before);
    });
    await t.test("catalog suggestions cannot silently enable unconfirmed models", () => {
      assert.deepEqual(appendDiscoveredModels(provider.models, [
        { id: "not-exposed", name: "not-exposed", suggestedBy: "base-url" },
      ]), provider.models);
    });
    await t.test("respects caller cancellation", async () => {
      const controller = new AbortController(); controller.abort();
      await assert.rejects(discoverOpenAIModels("magpie", provider, "fixture-key", {
        headers: { "X-Catalog": "fixture" }, signal: controller.signal,
      }));
    });
    await t.test("refuses to commit results for a changed endpoint", async () => {
      seed(); payload = live();
      onRequest = () => {
        const config = readConfig(); config.providers.magpie.baseUrl = "https://changed.invalid/v1"; writeConfig(config);
      };
      await assert.rejects(refreshProviderModels(pi, ctx, "magpie"), /changed during discovery/);
      onRequest = undefined;
      assert.equal(readConfig().providers.magpie.models.length, 1);
    });
    await t.test("re-reads config so edits made during discovery survive", async () => {
      seed(); payload = live();
      onRequest = () => {
        const config = readConfig(); config.providers.other.name = "edited during discovery";
        config.providers.magpie.models[0].maxTokens = 1234; writeConfig(config);
      };
      assert.equal(await refreshProviderModels(pi, ctx, "magpie"), 2);
      onRequest = undefined;
      assert.equal(readConfig().providers.other.name, "edited during discovery");
      assert.equal(readConfig().providers.magpie.models[0].maxTokens, 1234);
    });
    await t.test("startup refresh is opt-in and the explicit command works without TUI", async () => {
      seed(); payload = live();
      const commands: Record<string, any> = {}, events: Record<string, any> = {};
      registerModelRefresh({ ...pi,
        registerCommand: (name: string, definition: any) => { commands[name] = definition; },
        on: (name: string, handler: any) => { events[name] = handler; },
      });
      await events.session_start({}, ctx);
      assert.equal(readConfig().providers.magpie.models.length, 3);
      assert.equal(readConfig().providers.other.models.length, 1);
      await commands["provider-refresh"].handler("other", ctx);
      assert.equal(readConfig().providers.other.models.length, 3);
      status = 503;
      await commands["provider-refresh"].handler("magpie", ctx);
      assert.ok(notices.some((message) => message.includes("saved models retained")));
      assert.equal(readConfig().providers.magpie.models.length, 3);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
