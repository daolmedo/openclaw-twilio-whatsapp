import { strict as assert } from "node:assert";
import { test } from "node:test";
import { resolveTwilioInboundAccess } from "../src/access.js";

test("open policy admits messages without authorizing wildcard commands", () => {
  assert.deepEqual(
    resolveTwilioInboundAccess({
      channelConfig: { dmPolicy: "open", allowFrom: ["*"] },
      senderPhone: "+15551234567",
    }),
    {
      allowed: true,
      commandAuthorized: false,
      modelSwitchAllowed: false,
      restricted: false,
      reason: "dmPolicy is open",
    },
  );
});

test("an allowlisted sender may switch models but never gets OpenClaw commands", () => {
  const access = resolveTwilioInboundAccess({
    channelConfig: {
      dmPolicy: "allowlist",
      allowFrom: ["whatsapp:+15551234567"],
    },
    senderPhone: "+15551234567",
  });

  assert.equal(access.allowed, true);
  assert.equal(access.commandAuthorized, false);
  assert.equal(access.modelSwitchAllowed, true);
});

test("allowlist, pairing, and disabled policies block unapproved senders", () => {
  for (const dmPolicy of ["allowlist", "pairing", "disabled"] as const) {
    const access = resolveTwilioInboundAccess({
      channelConfig: { dmPolicy, allowFrom: ["+15550000000"] },
      senderPhone: "+15551234567",
    });
    assert.equal(access.allowed, false, dmPolicy);
    assert.equal(access.commandAuthorized, false, dmPolicy);
    assert.equal(access.modelSwitchAllowed, false, dmPolicy);
  }
});

const account = { accountSid: "AC1", authToken: "t", phoneNumber: "+15557654321" };

test("an agent's own number list overrides an open channel", () => {
  const channelConfig = {
    dmPolicy: "open" as const,
    allowFrom: ["*"],
    accounts: {
      sales: { ...account, allowFrom: ["+34 600 000 001", "whatsapp:+34600000002"] },
      support: account,
    },
  };
  const listed = resolveTwilioInboundAccess({ channelConfig, accountId: "sales", senderPhone: "whatsapp:+34600000001" });
  assert.equal(listed.allowed, true);
  assert.equal(listed.modelSwitchAllowed, true);
  assert.equal(listed.commandAuthorized, false);
  assert.equal(listed.restricted, true);

  const stranger = resolveTwilioInboundAccess({ channelConfig, accountId: "sales", senderPhone: "+34699999999" });
  assert.equal(stranger.allowed, false);
  assert.equal(stranger.restricted, true);

  // Agents without a list keep today's behaviour (anyone, no model switch).
  const open = resolveTwilioInboundAccess({ channelConfig, accountId: "support", senderPhone: "+34699999999" });
  assert.equal(open.allowed, true);
  assert.equal(open.modelSwitchAllowed, false);
  assert.equal(open.restricted, false);
});

test("an empty or wildcard-only agent list means no list", () => {
  for (const allowFrom of [[], ["*"]]) {
    const access = resolveTwilioInboundAccess({
      channelConfig: { dmPolicy: "open", allowFrom: ["*"], accounts: { a: { ...account, allowFrom } } },
      accountId: "a",
      senderPhone: "+34699999999",
    });
    assert.equal(access.allowed, true);
    assert.equal(access.restricted, false);
  }
});

test("a disabled channel stays disabled even for listed numbers", () => {
  const access = resolveTwilioInboundAccess({
    channelConfig: { dmPolicy: "disabled", accounts: { a: { ...account, allowFrom: ["+34600000001"] } } },
    accountId: "a",
    senderPhone: "+34600000001",
  });
  assert.equal(access.allowed, false);
});
