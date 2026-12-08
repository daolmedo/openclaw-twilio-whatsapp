/**
 * Cody / Cody Max switch for one WhatsApp conversation (cody-models plugin).
 * Same mechanism as the dashboard chat picker (cody-direct-chat): the
 * conversation's session is pinned with sessions.patch; picking the agent's
 * default removes the pin. A Cody Max pin left idle for hours goes back to
 * the default so a forgotten switch never bills a cold cache at Max prices.
 */

export type CodyModel = "cody" | "cody-max";
export type ModelCommand = CodyModel | "status";

export const CODY_MODEL_REFS: Record<CodyModel, string> = {
  cody: "cody/cody",
  "cody-max": "cody-max/cody-max",
};

const LABELS: Record<CodyModel, string> = { cody: "Cody", "cody-max": "Cody Max" };

/** Cody Max pins idle for longer than this go back to the agent default (Neon's cache lasts ~1.5–4 h). */
export const CODY_MAX_IDLE_REVERT_MS = 4 * 60 * 60 * 1000;

export type GatewayCall = (
  method: string,
  params: Record<string, unknown>,
) => Promise<{ ok: boolean; payload?: unknown; error?: { code?: string; message?: string } }>;

type Cfg = Record<string, unknown> | undefined;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** "/max", "/cody max", "/model cody-max" → cody-max; "/cody", "/model cody" → cody; "/modelo", "/model" → status. */
export function parseModelCommand(text: string): ModelCommand | undefined {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized.startsWith("/")) return undefined;
  const words = normalized.slice(1).split(" ");
  const [head, ...rest] = words;
  const arg = rest.join(" ").replace(/[\s_]/g, "-");
  const choice = (value: string): CodyModel | undefined => {
    if (["max", "cody-max", "codymax", "cody-max/cody-max"].includes(value)) return "cody-max";
    if (["cody", "cody/cody"].includes(value)) return "cody";
    return undefined;
  };
  if (head === "max" || head === "codymax") return rest.length === 0 ? "cody-max" : undefined;
  if (head === "cody") {
    if (rest.length === 0) return "cody";
    return arg === "max" ? "cody-max" : undefined;
  }
  if (head === "model" || head === "modelo") {
    if (rest.length === 0) return "status";
    return choice(arg);
  }
  return undefined;
}

/** True when the instance has both Cody providers configured. */
export function codyModelsAvailable(cfg: Cfg): boolean {
  const providers = record(record(cfg?.models)?.providers);
  return Boolean(providers?.cody && providers?.["cody-max"]);
}

function primaryOf(model: unknown): string | undefined {
  if (typeof model === "string" && model.trim()) return model.trim();
  const primary = record(model)?.primary;
  return typeof primary === "string" && primary.trim() ? primary.trim() : undefined;
}

/** The agent's configured primary model ref (per-agent entry, list entry, then defaults). */
export function agentDefaultModelRef(cfg: Cfg, agentId: string): string | undefined {
  const agents = record(cfg?.agents);
  const entry = record(record(agents?.entries)?.[agentId]);
  const listed = Array.isArray(agents?.list)
    ? record((agents.list as unknown[]).find((a) => record(a)?.id === agentId))
    : undefined;
  return primaryOf(entry?.model) ?? primaryOf(listed?.model) ?? primaryOf(record(agents?.defaults)?.model);
}

function defaultCodyModel(cfg: Cfg, agentId: string): CodyModel {
  return agentDefaultModelRef(cfg, agentId) === CODY_MODEL_REFS["cody-max"] ? "cody-max" : "cody";
}

type SessionState = { model: CodyModel; updatedAt?: number };

async function readSession(gateway: GatewayCall, sessionKey: string, agentId: string): Promise<SessionState | undefined> {
  const response = await gateway("chat.history", { sessionKey, agentId, limit: 1 });
  if (!response.ok) return undefined;
  const info = record(record(response.payload)?.sessionInfo);
  const model: CodyModel | undefined =
    info?.modelProvider === "cody-max" ? "cody-max" : info?.modelProvider === "cody" ? "cody" : undefined;
  if (!model) return undefined;
  const updatedAt = typeof info?.updatedAt === "number" ? info.updatedAt : undefined;
  return { model, updatedAt };
}

async function pin(gateway: GatewayCall, cfg: Cfg, agentId: string, sessionKey: string, model: CodyModel) {
  const ref = CODY_MODEL_REFS[model];
  return gateway("sessions.patch", {
    key: sessionKey,
    model: agentDefaultModelRef(cfg, agentId) === ref ? null : ref,
  });
}

/** Runs a /max, /cody or /modelo command and returns the WhatsApp reply. */
export async function runModelCommand(params: {
  command: ModelCommand;
  cfg: Cfg;
  agentId: string;
  sessionKey: string;
  gateway: GatewayCall;
}): Promise<string> {
  const { command, cfg, agentId, sessionKey, gateway } = params;
  const current = (await readSession(gateway, sessionKey, agentId).catch(() => undefined))?.model
    ?? defaultCodyModel(cfg, agentId);

  if (command === "status") {
    const other: CodyModel = current === "cody-max" ? "cody" : "cody-max";
    return `You are talking to ${LABELS[current]}. Type /${other === "cody-max" ? "max" : "cody"} to switch to ${LABELS[other]}.`;
  }
  if (command === current) {
    return `You are already talking to ${LABELS[current]}.`;
  }
  const result = await pin(gateway, cfg, agentId, sessionKey, command);
  if (!result.ok) {
    console.error(`[twilio-whatsapp] Model switch failed: ${result.error?.message ?? "unknown error"}`);
    return "I could not switch the model. Please try again in a moment.";
  }
  if (command === "cody-max") {
    return "You are now talking to Cody Max, for complex tasks. It uses 2–4× more credits than Cody, and your next message re-reads the whole conversation. Type /cody to go back. After 4 hours without messages, the conversation goes back to Cody on its own.";
  }
  return "You are now talking to Cody. Your next message re-reads the whole conversation.";
}

/**
 * Before a message reaches the agent: a conversation pinned to Cody Max that
 * has been idle for 4+ hours goes back to the agent's default. Returns the
 * notice to send, or undefined when nothing changed.
 */
export async function revertIdleCodyMax(params: {
  cfg: Cfg;
  agentId: string;
  sessionKey: string;
  gateway: GatewayCall;
  now?: number;
}): Promise<string | undefined> {
  const { cfg, agentId, sessionKey, gateway } = params;
  if (defaultCodyModel(cfg, agentId) === "cody-max") return undefined;
  const session = await readSession(gateway, sessionKey, agentId);
  if (session?.model !== "cody-max" || session.updatedAt === undefined) return undefined;
  if ((params.now ?? Date.now()) - session.updatedAt < CODY_MAX_IDLE_REVERT_MS) return undefined;
  const result = await pin(gateway, cfg, agentId, sessionKey, "cody");
  if (!result.ok) {
    console.error(`[twilio-whatsapp] Idle Cody Max revert failed: ${result.error?.message ?? "unknown error"}`);
    return undefined;
  }
  return "More than 4 hours have passed without messages, so this conversation is back on Cody. Type /max to keep using Cody Max.";
}
