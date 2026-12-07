import { randomUUID } from "node:crypto";
import { agentCommandFromGatewayIngress } from "../../agents/agent-command.js";
import type { AgentCommandDeliveryResult } from "../../agents/command/delivery-result.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { resolveChannelAccountEntry } from "../../routing/account-lookup.js";
import type { RuntimeEnv } from "../../runtime.js";
import { resolveModelOverridePolicy } from "../../tts/tts-settings.js";

export async function runDiscordVoiceCommand(
  opts: AgentCommandGatewayIngressOpts,
  runtime: RuntimeEnv,
  cfg: OpenClawConfig,
  readSourceChannelId: string | undefined,
) {
  const senderId = opts.runContext?.senderId;
  let commandOpts = opts;
  let capability: string | undefined;
  if (readSourceChannelId && senderId && opts.accountId && opts.agentId && opts.sessionKey) {
    const runId = opts.runId ?? randomUUID();
    capability = mintMessageActionTurnCapability({
      runId,
      agentId: opts.agentId,
      sessionKey: opts.sessionKey,
      sessionId: opts.sessionId,
      channelReadSource: {
        provider: "discord",
        accountId: opts.accountId,
        channelId: readSourceChannelId,
        senderId,
      },
      expiresWithRun: true,
    });
    commandOpts = { ...opts, runId, messageActionTurnCapability: capability };
  }
  try {
    const result = await agentCommandFromGatewayIngress(commandOpts, runtime, undefined);
    return resolveDiscordVoiceReply(result, cfg, opts.accountId);
  } finally {
    revokeMessageActionTurnCapability(capability);
  }
}

/** The batch voice caller joins these completed answers for one synthesis request. */
function resolveDiscordVoiceReply(
  result: AgentCommandDeliveryResult,
  cfg: OpenClawConfig,
  accountId: string | undefined,
): AgentCommandDeliveryResult {
  const channel = cfg.channels?.discord;
  const account = resolveChannelAccountEntry(
    channel?.accounts,
    normalizeAccountId(accountId),
    "discord",
  );
  const voice = account?.voice ?? channel?.voice;
  if (
    voice?.mode !== "stt-tts" ||
    !resolveModelOverridePolicy({
      ...cfg.tts?.modelOverrides,
      ...voice.tts?.modelOverrides,
    }).allowText
  ) {
    return result;
  }

  return {
    ...result,
    payloads: result.payloads.map((payload) => {
      const text = getReplyPayloadMetadata(payload)?.tts?.text;
      return text === undefined ? payload : copyReplyPayloadMetadata(payload, { ...payload, text });
    }),
  };
}
