import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import type { dispatchInboundDirectDmWithRuntime } from "openclaw/plugin-sdk/channel-inbound";
import twilio from "twilio";
import { BLOCKED_SENDER_NOTICE, MODEL_SWITCH_UNAVAILABLE, registerTwilioWhatsappHttpRoutes } from "../src/http-routes.js";
import { clearRuntimeForPhoneNumber, setRuntimeForPhoneNumber } from "../src/runtime-store.js";
import type { GatewayCall } from "../src/model-switch.js";

class FakeRequest extends EventEmitter {
  method = "POST";
  headers: Record<string, string> = {};
  destroyed = false;
  socket = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, pause() {}, resume() {} });
}

class FakeResponse {
  statusCode?: number;
  body = "";
  ended = false;
  writeHead(statusCode: number): this {
    this.statusCode = statusCode;
    return this;
  }
  end(body = ""): this {
    this.body = body;
    this.ended = true;
    return this;
  }
}

const accountSid = "AC123";
const authToken = "test-auth-token";
const toPhone = "+15550001111";
const webhookUrl = "https://example.test/whatsapp/events";

function setup(allowFrom: string[] | undefined) {
  const cfg = {
    models: { providers: { cody: {}, "cody-max": {} } },
    agents: { defaults: { model: { primary: "cody/cody" } } },
    channels: {
      "twilio-whatsapp": {
        dmPolicy: "open",
        allowFrom: ["*"],
        accounts: { sales: { accountSid, authToken, phoneNumber: toPhone, ...(allowFrom ? { allowFrom } : {}) } },
      },
    },
  };
  setRuntimeForPhoneNumber(toPhone, { cfg: cfg as never, accountId: "sales" });
  let route: { handler: (req: IncomingMessage, res: ServerResponse) => Promise<boolean> } | undefined;
  const dispatched: string[] = [];
  const sent: string[] = [];
  const gatewayCalls: Array<[string, Record<string, unknown>]> = [];
  const dispatchInbound = (async (params: { rawBody: string }) => {
    dispatched.push(params.rawBody);
  }) as unknown as typeof dispatchInboundDirectDmWithRuntime;
  const dispatchGateway: GatewayCall = async (method, params) => {
    gatewayCalls.push([method, params]);
    if (method === "chat.history") return { ok: true, payload: { sessionInfo: { modelProvider: "cody", updatedAt: Date.now() } } };
    return { ok: true, payload: {} };
  };
  const api = {
    runtime: {
      channel: {
        routing: {
          resolveAgentRoute: (input: { peer: { id: string } }) => ({
            agentId: "sales",
            sessionKey: `agent:sales:twilio-whatsapp:direct:${input.peer.id}`,
          }),
        },
      },
    },
    registerHttpRoute(registered: typeof route) {
      route = registered;
    },
  } as unknown as OpenClawPluginApi;
  registerTwilioWhatsappHttpRoutes(api, {
    dispatchInbound,
    dispatchGateway,
    sendMessage: async (opts) => {
      sent.push(`${opts.to}|${opts.body}`);
      return "SM1";
    },
  });

  async function receive(fromPhone: string, body: string) {
    const rawBody = new URLSearchParams({
      AccountSid: accountSid,
      From: `whatsapp:${fromPhone}`,
      To: `whatsapp:${toPhone}`,
      Body: body,
      NumMedia: "0",
    }).toString();
    const signature = twilio.getExpectedTwilioSignature(authToken, webhookUrl, Object.fromEntries(new URLSearchParams(rawBody)));
    const request = new FakeRequest();
    request.headers = { "x-twilio-signature": signature, "x-twilio-webhook-url": webhookUrl };
    const response = new FakeResponse();
    const handled = route!.handler(request as unknown as IncomingMessage, response as unknown as ServerResponse);
    request.emit("data", Buffer.from(rawBody));
    request.emit("end");
    await handled;
    return response;
  }
  return { receive, dispatched, sent, gatewayCalls, done: () => clearRuntimeForPhoneNumber(toPhone) };
}

test("a number outside the agent's list is told once and never reaches the agent", async () => {
  const h = setup(["+34600000001"]);
  const first = await h.receive("+34699999999", "hola");
  assert.equal(first.statusCode, 200);
  await h.receive("+34699999999", "¿hola?");
  assert.deepEqual(h.dispatched, []);
  assert.deepEqual(h.sent, [`+34699999999|${BLOCKED_SENDER_NOTICE}`]);

  await h.receive("+34600000001", "hola");
  assert.deepEqual(h.dispatched, ["hola"]);
  h.done();
});

test("a listed number switches to Cody Max without bothering the agent", async () => {
  const h = setup(["+34600000002"]);
  await h.receive("+34600000002", "/max");
  assert.deepEqual(h.dispatched, []);
  assert.deepEqual(h.gatewayCalls.at(-1), [
    "sessions.patch",
    { key: "agent:sales:twilio-whatsapp:direct:+34600000002", model: "cody-max/cody-max" },
  ]);
  assert.match(h.sent[0] ?? "", /Cody Max/);
  h.done();
});

test("an open number does not allow the model switch and keeps working as before", async () => {
  const h = setup(undefined);
  await h.receive("+34611111111", "/max");
  assert.deepEqual(h.sent, [`+34611111111|${MODEL_SWITCH_UNAVAILABLE}`]);
  assert.ok(h.gatewayCalls.every(([method]) => method !== "sessions.patch"));
  await h.receive("+34611111111", "hola");
  assert.deepEqual(h.dispatched, ["hola"]);
  assert.equal(h.gatewayCalls.length, 0);
  h.done();
});
