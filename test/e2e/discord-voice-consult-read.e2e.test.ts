import { createServer } from "node:http";
import { discordPlugin } from "../../extensions/discord/api.js";
import { loadDiscordVoiceTestHarness } from "../../extensions/discord/test-api.js";
import { refreshPreparedModelRuntimeSnapshots } from "../../src/agents/prepared-model-runtime.js";
import * as runtimePlugins from "../../src/agents/runtime-plugins.js";
import { getRuntimeConfig } from "../../src/config/config.js";
import {
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../../src/gateway/test-helpers.e2e.js";
import { acquireGatewayE2ePortBlock } from "../../src/gateway/test-helpers.listener.js";
import { createRuntimeTestRegistry } from "../../src/plugins/registry-runtime.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../src/plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../src/plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../../src/plugins/runtime/index.js";
import { createPluginRecord } from "../../src/plugins/status.test-fixtures.js";
import { resolveAgentRoute } from "../../src/routing/resolve-route.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import {
  closeHttpServer,
  listenLoopback,
  respondJson,
} from "../helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../helpers/openai-responses-model-fixture.js";
import { createScheduledMessageReadModel } from "../helpers/scheduled-message-read-model.js";

const { defineDiscordVoiceTests } = await loadDiscordVoiceTestHarness();
const accountId = "work";
const guildId = "135000000000000444";
const room = "135000000000000111";
const notes = "135000000000000222";
const speaker = "135000000000000333";

defineDiscordVoiceTests((h) => {
  h.it(
    "reads another allowed channel from an admitted Discord voice consult",
    { timeout: 120_000 },
    async () => {
      const marker = "The notes channel meets on Friday.";
      const token = "voice-read-fixture";
      await using servers = new AsyncDisposableStack();
      const discord = createServer((req, res) => {
        const path = new URL(req.url ?? "/", "http://localhost").pathname;
        if (req.method !== "GET" || req.headers.authorization !== `Bot ${token}`) {
          return respondJson(res, {}, 403);
        }
        if (path === `/api/v10/channels/${notes}`) {
          return respondJson(res, { id: notes, guild_id: guildId, name: "notes", type: 0 });
        }
        if (path === `/api/v10/channels/${notes}/messages`) {
          return respondJson(res, [
            { id: "135000000000000555", channel_id: notes, content: marker },
          ]);
        }
        respondJson(res, {}, 404);
      });
      const discordUrl = await listenLoopback(discord);
      servers.defer(() => closeHttpServer(discord));
      const modelId = "consult";
      const model = createScheduledMessageReadModel({
        modelId,
        apiKey: "test-token-placeholder",
        actionParams: { action: "read", channel: "discord", target: `channel:${notes}`, limit: 1 },
      });
      const provider = await startOpenAiResponsesModelServer({
        modelId,
        bindError: "Model failed to bind",
        onRequest: model.respond,
      });
      servers.defer(provider.close);

      await withOpenClawTestState(
        {
          label: "discord-voice-consult",
          env: {
            DISCORD_API_URL: `${discordUrl}/api/v10`,
            OPENCLAW_TEST_MINIMAL_GATEWAY: "1",
            OPENCLAW_SKIP_CHANNELS: undefined,
            OPENCLAW_SKIP_PROVIDERS: undefined,
            OPENCLAW_GATEWAY_TOKEN: undefined,
            OPENCLAW_GATEWAY_URL: undefined,
          },
        },
        async (state) => {
          await using cleanup = new AsyncDisposableStack();
          const portClaim = await acquireGatewayE2ePortBlock();
          cleanup.defer(() => portClaim.release());
          const cfg = createOpenAiResponsesModelConfig({
            baseUrl: provider.baseUrl,
            providerId: "mock-openai",
            modelId,
            reasoning: false,
            toolProfile: "messaging",
          });
          const account = h.makeAgentProxyConfig({
            token,
            actions: { messages: true },
            allowFrom: [speaker],
            groupPolicy: "allowlist",
            guilds: {
              [guildId]: { channels: { [room]: { enabled: true }, [notes]: { enabled: true } } },
            },
          });
          cfg.channels = {
            discord: {
              defaultAccount: "other",
              accounts: { other: { token: "other-account-fixture" }, work: account },
            },
          };
          cfg.agents = { ...cfg.agents, entries: { main: { workspace: state.workspaceDir } } };
          cfg.plugins = { allow: ["discord"], slots: { memory: "none" } };
          cfg.tools = { allow: ["message"], codeMode: { enabled: false }, toolSearch: false };
          const gatewayToken = "synthetic-consult-gateway";
          cfg.gateway = {
            mode: "local",
            port: portClaim.port,
            auth: { mode: "token", token: gatewayToken },
          };

          const snapshot = captureActivePluginRegistrySnapshot();
          cleanup.defer(() => restoreActivePluginRegistrySnapshot(snapshot));
          const owner = createRuntimeTestRegistry(createPluginRuntime());
          const api = owner.createApi(
            createPluginRecord({ id: "discord", origin: "global", trustedOfficialInstall: true }),
            { config: cfg, registrationMode: "full" },
          );
          api.registerChannel({ plugin: { ...discordPlugin, status: undefined } });
          setActivePluginRegistry(owner.registry);
          // Minimal Gateway startup omits channel transport. Both agent preparation paths borrow the installed plugin.
          const load = h.vi
            .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandle")
            .mockImplementation((_params, onPrimaryRegistry) => {
              onPrimaryRegistry?.(owner.registry);
              return owner.registry;
            });
          cleanup.defer(() => {
            load.mockRestore();
          });
          const acquire = h.vi
            .spyOn(runtimePlugins, "acquireAgentRuntimePluginRegistry")
            .mockResolvedValue({ registry: owner.registry, primaryRegistry: owner.registry });
          cleanup.defer(() => {
            acquire.mockRestore();
          });
          const gateway = await startGatewayWithClient({
            portClaim,
            cfg,
            configPath: state.configPath,
            token: gatewayToken,
            scopes: ["operator.read"],
          });
          cleanup.defer(() => gateway.server.close());
          cleanup.defer(() => disconnectGatewayClient(gateway.client));
          await gateway.server.startupSettled;
          await refreshPreparedModelRuntimeSnapshots(getRuntimeConfig(), {
            gatewayLifecycle: true,
            catalogMode: "static",
          });

          const route = resolveAgentRoute({
            cfg,
            channel: "discord",
            accountId,
            guildId,
            peer: { kind: "channel", id: room },
          });
          h.resolveAgentRouteMock.mockReturnValue(route);
          h.agentCommandMock.mockImplementation(api.runtime.agent.runCommandFromIngress);
          h.resolveConfiguredRealtimeVoiceProviderMock.mockReturnValue({
            provider: { id: "openai" },
            capabilities: { handlesAgentConsult: true },
            providerConfig: { model: "voice-fixture" },
          });
          const client = h.createClient();
          client.fetchChannel.mockResolvedValue({
            id: room,
            type: 2,
            guildId,
            guild: { id: guildId, name: "Fixture" },
          });
          const voice = h.createManager(account, client, cfg, accountId);
          cleanup.defer(() => voice.destroy());
          await withPluginRuntimeRegistryScope(owner.registry, async () => {
            h.expect(await voice.join({ guildId, channelId: room })).toMatchObject({ ok: true });
            const entry = h.getSessionEntry(voice, guildId);
            const admitted = h.expectDefined(
              await h.getVoiceReceive(voice).resolveDiscordVoiceIngressContext(entry, speaker),
              "admitted speaker",
            );
            h.beginSpeakerTurn(entry, {
              ...admitted,
              userId: speaker,
              realAdmission: true,
            }).close();
            const consult = h.expectDefined(
              h.lastRealtimeBridgeParams().runAgentConsult,
              "voice consult",
            );
            h.expect((await consult({ prompt: "Read the most recent note." })).text).toContain(
              marker,
            );
          });
        },
      );
    },
  );
});
