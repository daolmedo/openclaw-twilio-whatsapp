import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  CODY_MAX_IDLE_REVERT_MS,
  parseModelCommand,
  revertIdleCodyMax,
  runModelCommand,
  type GatewayCall,
} from "../src/model-switch.js";

test("parses the WhatsApp model commands", () => {
  const cases: Array<[string, string | undefined]> = [
    ["/max", "cody-max"],
    ["/MAX ", "cody-max"],
    ["/cody max", "cody-max"],
    ["/cody", "cody"],
    ["/modelo", "status"],
    ["/model", "status"],
    ["/model cody-max", "cody-max"],
    ["/modelo cody max", "cody-max"],
    ["/modelo cody", "cody"],
    ["/model gpt-5", undefined],
    ["/max please", undefined],
    ["hola /max", undefined],
    ["max", undefined],
    ["/reset", undefined],
  ];
  for (const [text, expected] of cases) assert.equal(parseModelCommand(text), expected, text);
});

const cfg = {
  models: { providers: { cody: {}, "cody-max": {} } },
  agents: { defaults: { model: { primary: "cody/cody" } }, list: [{ id: "lisu", model: "cody-max/cody-max" }] },
};

function fakeGateway(session: { modelProvider: string; updatedAt?: number }) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const gateway: GatewayCall = async (method, params) => {
    calls.push([method, params]);
    if (method === "chat.history") return { ok: true, payload: { sessionInfo: session } };
    return { ok: true, payload: {} };
  };
  return { gateway, calls };
}

test("/max pins the conversation and /cody on a Cody agent removes the pin", async () => {
  const toMax = fakeGateway({ modelProvider: "cody" });
  const reply = await runModelCommand({ command: "cody-max", cfg, agentId: "a1", sessionKey: "k", gateway: toMax.gateway });
  assert.match(reply, /Cody Max/);
  assert.deepEqual(toMax.calls.at(-1), ["sessions.patch", { key: "k", model: "cody-max/cody-max" }]);

  const back = fakeGateway({ modelProvider: "cody-max" });
  await runModelCommand({ command: "cody", cfg, agentId: "a1", sessionKey: "k", gateway: back.gateway });
  assert.deepEqual(back.calls.at(-1), ["sessions.patch", { key: "k", model: null }]);
});

test("asking for the current model does not patch", async () => {
  const same = fakeGateway({ modelProvider: "cody" });
  assert.match(await runModelCommand({ command: "cody", cfg, agentId: "a1", sessionKey: "k", gateway: same.gateway }), /already talking/);
  assert.match(await runModelCommand({ command: "status", cfg, agentId: "a1", sessionKey: "k", gateway: same.gateway }), /You are talking to Cody\./);
  assert.ok(same.calls.every(([method]) => method !== "sessions.patch"));
});

test("an idle Cody Max conversation goes back to Cody after 4 hours", async () => {
  const now = 10_000_000_000;
  const idle = fakeGateway({ modelProvider: "cody-max", updatedAt: now - CODY_MAX_IDLE_REVERT_MS - 1 });
  const notice = await revertIdleCodyMax({ cfg, agentId: "a1", sessionKey: "k", gateway: idle.gateway, now });
  assert.match(notice ?? "", /back on Cody/);
  assert.deepEqual(idle.calls.at(-1), ["sessions.patch", { key: "k", model: null }]);

  const recent = fakeGateway({ modelProvider: "cody-max", updatedAt: now - 60_000 });
  assert.equal(await revertIdleCodyMax({ cfg, agentId: "a1", sessionKey: "k", gateway: recent.gateway, now }), undefined);

  // An agent whose default is Cody Max is left alone.
  const maxAgent = fakeGateway({ modelProvider: "cody-max", updatedAt: 0 });
  assert.equal(await revertIdleCodyMax({ cfg, agentId: "lisu", sessionKey: "k", gateway: maxAgent.gateway, now }), undefined);
  assert.equal(maxAgent.calls.length, 0);
});
