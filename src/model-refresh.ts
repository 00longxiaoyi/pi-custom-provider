import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverOpenAIModels } from "./discovery";
import { readConfig, writeConfig } from "./models-config";
import { syncConfiguredProviders } from "./provider-registry";
import type { DiscoveredModel, ModelConfig, ProviderConfig } from "./types";

/** Append confirmed live IDs without overwriting user metadata or removing saved models. */
export function appendDiscoveredModels(existing: ModelConfig[], discovered: DiscoveredModel[]): ModelConfig[] {
  const result = [...existing];
  const seen = new Set(existing.map((model) => model.id));
  for (const candidate of discovered) {
    if (!candidate.id || candidate.suggestedBy === "base-url" || seen.has(candidate.id)) continue;
    const { suggestedBy: _source, ...model } = candidate;
    result.push(model);
    seen.add(model.id);
  }
  return result;
}

export async function refreshProviderModels(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  providerId: string,
): Promise<number> {
  const provider = readConfig().providers[providerId];
  if (!provider) throw new Error(`Unknown provider: ${providerId}`);
  if (provider.oauthProvider) throw new Error("Use /provider-setup to discover OAuth-backed models.");
  // Pi resolves stored keys, environment/command references and request headers.
  const auth = await ctx.modelRegistry.getProviderAuth(providerId);
  if (!auth) throw new Error(`No usable credentials for provider: ${providerId}`);
  const headers = Object.fromEntries(
    Object.entries(auth.auth.headers || {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  const discovered = await discoverOpenAIModels(
    providerId,
    { ...provider, baseUrl: auth.auth.baseUrl || provider.baseUrl },
    auth.auth.apiKey || "",
    { headers, signal: ctx.signal },
  );
  // Re-read after I/O so unrelated edits and providers are never overwritten.
  const config = readConfig();
  const current = config.providers[providerId];
  if (!current || discoveryConfig(current) !== discoveryConfig(provider)) {
    throw new Error(`Provider changed during discovery: ${providerId}. Retry the refresh.`);
  }
  const models = appendDiscoveredModels(current.models, discovered);
  const added = models.length - current.models.length;
  if (added > 0) {
    config.providers[providerId] = { ...current, models };
    writeConfig(config);
    syncConfiguredProviders(pi, config);
  }
  return added;
}

function discoveryConfig(provider: ProviderConfig): string {
  const { models: _models, ...connection } = provider;
  return JSON.stringify(connection);
}

export function registerModelRefresh(pi: ExtensionAPI): void {
  let refreshing: Promise<void> | undefined;
  const refresh = (ctx: ExtensionContext, ids: string[], reportSuccess: boolean): Promise<void> => {
    if (refreshing) {
      ctx.ui.notify("A provider refresh is already running.", "warning");
      return refreshing;
    }
    refreshing = (async () => {
      for (const id of ids) {
        try {
          const added = await refreshProviderModels(pi, ctx, id);
          if (reportSuccess || added > 0) ctx.ui.notify(`${id}: added ${added} model(s).`);
        } catch {
          // Provider/auth errors can include secrets; don't echo arbitrary exceptions.
          ctx.ui.notify(`${id}: model refresh failed; saved models retained. Check credentials and the model endpoint.`, "warning");
        }
      }
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  };

  pi.registerCommand("provider-refresh", {
    description: "Append live models without changing saved model settings: /provider-refresh [provider-id]",
    handler: async (args, ctx) => {
      const config = readConfig();
      const id = args.trim();
      const ids = id ? [id] : Object.keys(config.providers);
      await refresh(ctx, ids, true);
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    const ids = Object.entries(readConfig().providers)
      .filter(([, provider]) => provider.autoDiscoverModels)
      .map(([id]) => id);
    if (ids.length) await refresh(ctx, ids, false);
  });
}
