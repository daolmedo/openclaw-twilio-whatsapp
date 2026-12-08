import {
  normalizePhoneNumber,
  type TwilioChannelConfig,
  type TwilioDmPolicy,
} from "./accounts.js";

export type TwilioInboundAccess = {
  allowed: boolean;
  /**
   * OpenClaw's own slash/control commands (/bash, /restart, /model...). Never
   * granted over WhatsApp: a phone number is not a strong enough identity to
   * run commands on the instance. Our own commands (Cody model switch) are
   * gated by `modelSwitchAllowed` instead.
   */
  commandAuthorized: boolean;
  /** The sender may switch this conversation between Cody and Cody Max. */
  modelSwitchAllowed: boolean;
  /**
   * The number only talks to listed senders (per-agent list or a channel
   * allowlist), so a blocked sender should be told why instead of silence.
   */
  restricted: boolean;
  reason: string;
};

function normalizeAllowEntry(value: string | number): string {
  const raw = String(value).trim();
  return raw === "*" ? raw : normalizePhoneNumber(raw);
}

function specificEntries(values: Array<string | number> | undefined): string[] {
  return (values ?? []).map(normalizeAllowEntry).filter((entry) => entry && entry !== "*");
}

export function resolveTwilioInboundAccess(params: {
  channelConfig?: TwilioChannelConfig;
  accountId?: string;
  senderPhone: string;
}): TwilioInboundAccess {
  const sender = normalizePhoneNumber(params.senderPhone);
  const policy: TwilioDmPolicy = params.channelConfig?.dmPolicy ?? "pairing";

  if (policy === "disabled") {
    return { allowed: false, commandAuthorized: false, modelSwitchAllowed: false, restricted: false, reason: "dmPolicy is disabled" };
  }

  // Per-number (per-agent) list set from the Cody dashboard. When present it
  // decides on its own: only those senders talk to this agent.
  const accountEntries = params.accountId
    ? specificEntries(params.channelConfig?.accounts?.[params.accountId]?.allowFrom)
    : [];
  if (accountEntries.length > 0) {
    const matched = accountEntries.includes(sender);
    return {
      allowed: matched,
      commandAuthorized: false,
      modelSwitchAllowed: matched,
      restricted: true,
      reason: matched ? "sender is in the agent's allowed numbers" : "sender is not in the agent's allowed numbers",
    };
  }

  const entries = (params.channelConfig?.allowFrom ?? []).map(normalizeAllowEntry);
  const hasSpecificMatch = entries.some((entry) => entry !== "*" && entry === sender);
  const hasWildcard = entries.includes("*");

  if (policy === "open") {
    // Anyone may talk to the agent, but a public number must not let anyone
    // spend Cody Max credits.
    return { allowed: true, commandAuthorized: false, modelSwitchAllowed: hasSpecificMatch, restricted: false, reason: "dmPolicy is open" };
  }

  if (hasSpecificMatch || hasWildcard) {
    return {
      allowed: true,
      commandAuthorized: false,
      modelSwitchAllowed: hasSpecificMatch,
      restricted: !hasWildcard,
      reason: `${policy} sender matched allowFrom`,
    };
  }

  return {
    allowed: false,
    commandAuthorized: false,
    modelSwitchAllowed: false,
    restricted: true,
    reason:
      policy === "pairing"
        ? "pairing is required and this plugin has no paired sender entry"
        : "sender is not in allowFrom",
  };
}
