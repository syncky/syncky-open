import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeys, handleMessage, sealEnvelope } from "../agent.mjs";

test("the minimal agent reports a confirmed phone's waiting request and ignores unknown statuses", async (t) => {
  const agent = await generateKeys(), device = await generateKeys();
  const state = { hub_id: "hub_AAAAAAAAAAAAAAAAAAAAAA", member_id: "m_agent_1", ...agent,
    members: { m_dev_1: { pk: device.pk, state: "confirmed" } } };
  const request_ref = "a".repeat(32);
  const logs = t.mock.method(console, "log", () => {});
  const receive = async (seq, status) => {
    const plaintext = JSON.stringify({ v: 1, type: "request_status", request: "access_request",
      request_ref, status, expires_at: "2026-12-05T10:00:00Z" });
    const envelope = await sealEnvelope({ hubId: state.hub_id, from: "m_dev_1", sk: device.sk,
      recipients: [{ member_id: state.member_id, pk: agent.pk }], kind: "control", plaintext });
    await handleMessage(null, state, { ...envelope, seq });
  };
  await receive(1, "awaiting_user");
  await receive(2, "future_status");
  assert.deepEqual(logs.mock.calls.map(call => call.arguments[0]), [
    `seq 1: access_request ${request_ref}: awaiting_user`, "seq 2: skipped (control message)",
  ]);
});
