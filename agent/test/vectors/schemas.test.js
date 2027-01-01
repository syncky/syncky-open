import { describe, it, before } from "node:test";
import assert from "node:assert/strict";

import { SCHEMA_ID_BASE, loadSchemas } from "../../src/protocol-files.js";
import { createLocalValidator } from "../../src/send.js";
import { loadJson, loadVectors } from "../support/protocol-files.js";
import { createValidator } from "../support/validator.js";
import { diagnosticsFixture } from "../support/diagnostics.js";

const FILE_DEFS = {
  "types.json": ["types.schema.json", "types_file"],
  "units.json": ["units.schema.json", "units_file"],
  "messages.json": ["messages.schema.json", "messages_file"],
  "test-vectors/rfc9180-auth-x25519-sha256-chacha20poly1305.json": ["test-vectors.schema.json", "rfc9180_file"],
  "test-vectors/keys.json": ["test-vectors.schema.json", "keys_file"],
  "test-vectors/envelopes.json": ["test-vectors.schema.json", "envelopes_file"],
  "test-vectors/envelopes-negative.json": ["test-vectors.schema.json", "envelopes_negative_file"],
  "test-vectors/envelope-shape.json": ["test-vectors.schema.json", "envelope_shape_file"],
  "test-vectors/inner-messages.json": ["test-vectors.schema.json", "inner_messages_file"],
  "test-vectors/series-parts.json": ["test-vectors.schema.json", "series_parts_file"],
  "test-vectors/scope-filter.json": ["test-vectors.schema.json", "scope_filter_file"],
  "test-vectors/card-format.json": ["test-vectors.schema.json", "card_format_file"],
  "test-vectors/card-links.json": ["test-vectors.schema.json", "card_links_file"],
  "test-vectors/fingerprints.json": ["test-vectors.schema.json", "fingerprints_file"],
  "test-vectors/pair-uris.json": ["test-vectors.schema.json", "pair_uris_file"],
  "test-vectors/pair-links.json": ["test-vectors.schema.json", "pair_links_file"],
  "test-vectors/pair-codes.json": ["test-vectors.schema.json", "pair_codes_file"],
  "test-vectors/pairing-scope.json": ["test-vectors.schema.json", "pairing_scope_file"],
  "test-vectors/app-attest-client-data.json": ["test-vectors.schema.json", "app_attest_client_data_file"],
  "test-vectors/webhook-signatures.json": ["test-vectors.schema.json", "webhook_signatures_file"],
  "test-vectors/webhook-requests.json": ["test-vectors.schema.json", "webhook_requests_file"],
  "test-vectors/webhook-exchanges.json": ["test-vectors.schema.json", "webhook_exchanges_file"],
  "test-vectors/bridge-json.json": ["test-vectors.schema.json", "bridge_json_file"],
  "test-vectors/command-policy.json": ["test-vectors.schema.json", "command_policy_file"],
};

const SUBSCHEMA = new Set([
  "not", "if", "then", "else", "items", "contains", "additionalProperties", "propertyNames",
  "unevaluatedItems", "unevaluatedProperties", "additionalItems",
]);
const SUBSCHEMA_ARRAY = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SUBSCHEMA_MAP = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

function formatKeywordPointers(schema, pointer = "") {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [];
  const found = [];
  for (const [key, value] of Object.entries(schema)) {
    const here = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    if (key === "format") found.push(here);
    if (SUBSCHEMA.has(key)) {
      if (Array.isArray(value)) value.forEach((s, i) => found.push(...formatKeywordPointers(s, `${here}/${i}`)));
      else found.push(...formatKeywordPointers(value, here));
    } else if (SUBSCHEMA_ARRAY.has(key) && Array.isArray(value)) {
      value.forEach((s, i) => found.push(...formatKeywordPointers(s, `${here}/${i}`)));
    } else if (SUBSCHEMA_MAP.has(key) && value && typeof value === "object") {
      for (const [name, s] of Object.entries(value)) {
        found.push(...formatKeywordPointers(s, `${here}/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`));
      }
    }
  }
  return found;
}

describe("protocol files validate against protocol/schemas", () => {
  let validator;
  before(async () => {
    validator = await createValidator();
  });

  it('generates the additive access limit while keeping legacy table rows', () => {
    const table = loadJson('messages.json');
    assert.equal(table.limits.max_access_envelope_bytes, 131072);
    assert.equal(table.limits.max_control_envelope_bytes, 4096);
    for (const type of ['access_request', 'access_reply']) assert.equal(table.messages[type].max_envelope_bytes, 4096);
  });

  for (const [file, [schemaFile, def]] of Object.entries(FILE_DEFS)) {
    it(`${file} validates against ${schemaFile}#/$defs/${def}`, () => {
      const result = validator.validate(schemaFile, def, loadJson(file));
      assert.deepEqual(result.errors, []);
      assert.equal(result.ok, true);
    });
  }

  it("accepts background as either the first or a joined sync cause", () => {
    const run = { started_at: "2026-11-05T12:00:00Z", app_at_start: "background", app_now: "on_screen", process_age_s: 12 };
    for (const [started_by, joined] of [["background", "foreground"], ["foreground", "background"]]) {
      const result = validator.validate("inner-sync.schema.json", "run", { ...run, started_by, joined_by: [joined] });
      assert.deepEqual(result.errors, []);
    }
  });

  it("accepts opted-in server interims and requires versions without rejection details on them", () => {
    const schema = "inner-commands.schema.json";
    const reply = { v: 1, type: "commands", commands: [] };
    assert.equal(validator.validate(schema, "server_commands", { ...reply, interim: true }).ok, true);
    assert.equal(validator.validate(schema, "server_commands", { ...reply, interim: "true" }).ok, false);
    const interim = { command_id: "c1", version: 1, status: "awaiting_user" };
    const declined = { command_id: "c2", version: 1, status: "rejected", reason: "type_not_allowed", detail: "declined_by_user" };
    const results = (...rows) => ({ v: 1, type: "results", results: rows });
    assert.equal(validator.validate(schema, "server_results", results(interim, declined)).ok, true);
    assert.equal(validator.validate(schema, "server_results", results({ ...interim, version: undefined })).ok, false);
    assert.equal(validator.validate(schema, "server_results", results({ ...interim, detail: "hold_expired" })).ok, false);
  });

  it("published pairing and webhook schemas use neutral label grammar", () => {
    const pairing = loadVectors("pair-uris").cases.find(c => c.input && c.input.url_scheme === "syncky");
    const webhook = loadVectors("webhook-requests").cases[0];
    for (const scheme of ["syncky", "syncky-alpha", "syncky-beta-2", "syncky-a0"]) {
      const pair = { ...pairing, input: { ...pairing.input, url_scheme: scheme } };
      const hook = { ...webhook, url_scheme: scheme, link: webhook.link.replace(/^syncky:/, `${scheme}:`) };
      assert.equal(validator.validate("test-vectors.schema.json", "pair_uris_file", { ...loadVectors("pair-uris"), cases: [pair] }).ok, true);
      assert.equal(validator.validate("test-vectors.schema.json", "webhook_request_case", hook).ok, true);
    }
    for (const scheme of ["syncky-", "syncky-2alpha", "syncky-alpha--beta", "syncky-Alpha", "syncky-alpha.beta"]) {
      const hook = { ...webhook, url_scheme: scheme, link: webhook.link.replace(/^syncky:/, `${scheme}:`) };
      assert.equal(validator.validate("test-vectors.schema.json", "webhook_request_case", hook).ok, false);
    }
  });

  it("the notification branch is closed, takes long text and accepts safe whole epoch seconds", () => {
    const file = "inner-commands.schema.json";
    const notice = { command_id: "notice", version: 1, op: "action", type: "notification", title: "🟢".repeat(100) };
    const inner = command => ({ v: 1, type: "commands", commands: [command] });
    for (const patch of [{}, { body: "" }, { title: "🟢".repeat(500), body: "🟢".repeat(5000), deliver_at: Number.MAX_SAFE_INTEGER }, { deliver_at: -Number.MAX_SAFE_INTEGER }]) {
      assert.equal(validator.validate(file, "commands", inner({ ...notice, ...patch })).ok, true);
    }
    for (const patch of [{ title: undefined }, { title: "" }, { title: 4 }, { body: null },
      { deliver_at: null }, { deliver_at: "12" }, { deliver_at: 1.5 }, { deliver_at: Number.MAX_SAFE_INTEGER + 1 },
      { deliver_at: -Number.MAX_SAFE_INTEGER - 1 }, { url: "https://example.invalid" }, { type: "unregistered_kind" }]) {
      assert.equal(validator.validate(file, "commands", inner({ ...notice, ...patch })).ok, false);
    }
  });

  it("notification text requires a non-blank title and permits LF only in the body", () => {
    const notice = { command_id: "notice", version: 1, op: "action", type: "notification", title: "Ready 🙂", body: "First\nSecond\n" };
    const accepts = command => validator.validate("inner-commands.schema.json", "command_action_notification", command).ok;
    assert.equal(accepts(notice), true);
    for (const title of [" \u00a0\u2003", "Ready\n", "Ready\u001f", "Ready\u009f", "\ud800", "\udfff"]) {
      assert.equal(accepts({ ...notice, title }), false);
    }
    for (const body of ["\r\n", "a\tb", "a\u007fb", "a\u0085b", "a\ud800b", "a\udfffb"]) {
      assert.equal(accepts({ ...notice, body }), false);
    }
  });

  it("reminders and calendar events accept their schedule and remove variants only", () => {
    const file = "inner-commands.schema.json";
    const valid = (type, fields) => validator.validate(file, "commands", {
      v: 1, type: "commands", commands: [{ command_id: "item", version: 1, op: "action", type, ...fields }],
    }).ok;
    const title = "Ready 🙂";
    const date = "2028-02-29";

    for (const fields of [{ title }, { title, due_date: date }, { title, due_at: 0, notes: "First\nSecond" }, { remove: true }]) {
      assert.equal(valid("reminder", fields), true, JSON.stringify(fields));
    }
    for (const fields of [{ title: " " }, { title, due_at: 0, due_date: date }, { title, due_at: 0.5 }, { title, notes: "a\rb" }, { remove: false }]) {
      assert.equal(valid("reminder", fields), false, JSON.stringify(fields));
    }
    for (const fields of [{ title, date }, { title, start_at: 0, end_at: 3600, alert_offset_seconds: 604800 }, { title, date, alert_offset_seconds: 604801 }, { remove: true }]) {
      assert.equal(valid("calendar_event", fields), true, JSON.stringify(fields));
    }
    for (const fields of [{ title, start_at: 0 }, { title, date, start_at: 0, end_at: 3600 },
      { title, date, alert_offset_seconds: -1 }, { title, date, location: "Office" }, { title, remove: true }]) {
      assert.equal(valid("calendar_event", fields), false, JSON.stringify(fields));
    }
  });

  it("alarms accept a fixed time, a whole-second countdown or an identity-only removal", () => {
    const accepts = fields => validator.validate("inner-commands.schema.json", "commands", {
      v: 1, type: "commands", commands: [{ command_id: "alarm", version: 1, op: "action", type: "alarm", ...fields }],
    }).ok;
    const label = "🥖".repeat(60);
    const at = 1791709201;
    for (const fields of [{ label, at }, { label: `${label}🥖`, at }, { label, duration_seconds: 1 }, { label, duration_seconds: 86401 }, { remove: true }]) {
      assert.equal(accepts(fields), true, JSON.stringify(fields));
    }
    for (const fields of [{ label, at, duration_seconds: 1 }, { label }, { label, at: at + 0.5 }, { label, duration_seconds: 0 },
      { label: "Ring\n", at }, { remove: true, at }, { remove: false }]) {
      assert.equal(accepts(fields), false, JSON.stringify(fields));
    }
  });

  it("clipboard commands require plain text and allow line feeds", () => {
    const accepts = fields => validator.validate("inner-commands.schema.json", "commands", {
      v: 1, type: "commands", commands: [{ command_id: "copy", version: 1, op: "action", type: "clipboard", ...fields }],
    }).ok;
    assert.equal(accepts({ text: "First\nSecond 🙂\n" }), true);
    assert.equal(accepts({ text: "🙂".repeat(1024) + "x".repeat(4097) }), true);
    for (const fields of [{}, { text: "" }, { text: 123 }, { text: "a\rb" },
      { text: "a\u0085b" }, { text: "\ud800" }, { text: "Copy this", remove: true }]) {
      assert.equal(accepts(fields), false);
    }
  });

  it("Find phone accepts only the command identity and rejects extra action fields", () => {
    const accepts = fields => validator.validate("inner-commands.schema.json", "commands", {
      v: 1, type: "commands", commands: [{ command_id: "ring", version: 1, op: "action", type: "find_phone", ...fields }],
    }).ok;
    assert.equal(accepts({}), true);
    for (const fields of [{ message: "" }, { message: "🔔" }, { message: null }, { message: "🔔".repeat(61) }, { message: "a\nb" },
      { message: "a\u2028b" }, { message: "\ud800" }, { remove: true }]) assert.equal(accepts(fields), false);
  });

  it("urgent wake and a Find phone feature label are required together on submission and delivery", () => {
    const { envelope } = loadVectors("envelopes").cases.find(item => item.name === "commands_water_to_dev1");
    for (const [def, fields] of [["submitted", {}], ["delivered", { seq: 1 }]]) {
      const valid = patch => validator.validate("envelope.schema.json", def, { ...envelope, ...fields, ...patch }).ok;
      assert.equal(valid({ feature: "find_phone", wake: "urgent" }), true);
      assert.equal(valid({ feature: "notification" }), true);
      for (const patch of [{ wake: "urgent" }, { feature: "find_phone" }, { feature: "notification", wake: "urgent" },
        { feature: "find_phone", wake: null }, { feature: "find_phone", wake: "other" },
        { feature: "find_phone", wake: "urgent", kind: "control" }, { feature: "notification", diagnostics: "archive" },
        { feature: "find_phone", wake: "urgent", kind: "control", access: "request" }]) {
        assert.equal(valid(patch), false);
      }
    }
  });

  it("published diagnostics schemas bound opaque channel labels", () => {
    for (const channel of ["release", "unknown", "alpha", "beta-2"]) {
      const value = diagnosticsFixture(); value.app.channel = channel;
      assert.equal(validator.validate("inner-diagnostics.schema.json", "diagnostics", value).ok, true);
    }
    for (const channel of ["", "Alpha", "alpha--beta", "alpha\n", "a".repeat(33)]) {
      const value = diagnosticsFixture(); value.app.channel = channel;
      assert.equal(validator.validate("inner-diagnostics.schema.json", "diagnostics", value).ok, false);
    }
  });

  it("location controls carry command identity only for request replies", () => {
    const accepts = value => validator.validate("inner-system.schema.json", "system", value).ok;
    const tracking = { v: 1, type: "location", source: "tracking", latitude: -90, longitude: 180,
      horizontal_accuracy: 0, timestamp: "2024-02-29T09:40:10.1234Z" };
    const request = { ...tracking, source: "request", command_id: "loc-1", version: 2 };
    assert.equal(accepts(tracking), false);
    assert.equal(accepts(request), true);
    for (const fields of [{ command_id: undefined }, { version: undefined },
      { latitude: -91 }, { longitude: 181 }, { horizontal_accuracy: Infinity }, { horizontal_accuracy: -1 },
      { timestamp: "2026-02-29T09:40:10Z" }, { timestamp: "2026-11-26T08:40:10+01:00" }]) {
      assert.equal(accepts({ ...request, ...fields }), false);
    }
    const command = { command_id: "loc-1", version: 1, op: "action", type: "location_request" };
    const acceptsCommand = item => validator.validate("inner-commands.schema.json", "commands",
      { v: 1, type: "commands", commands: [item] }).ok;
    assert.equal(acceptsCommand(command), true);
    assert.equal(acceptsCommand({ ...command, longitude: 0 }), false);
  });

  it("production validation rejects overflowing location accuracy", () => {
    const validate = createLocalValidator(loadSchemas());
    const raw = '{"v":1,"type":"location","source":"request","command_id":"loc-1","version":1,"latitude":48,"longitude":16,'
      + '"horizontal_accuracy":1e999,"timestamp":"2026-11-26T08:10:00Z"}';
    assert.doesNotThrow(() => validate(JSON.parse(raw.replace("1e999", String(Number.MAX_VALUE)))));
    assert.throws(() => validate(JSON.parse(raw)), { code: "schema_invalid" });
  });

  it("clipboard controls require the exact v1 text message", () => {
    const accepts = value => validator.validate("inner-system.schema.json", "system", value).ok;
    const clipboard = { v: 1, type: "clipboard", text: "First\nSecond 🙂" };
    assert.equal(accepts(clipboard), true);
    assert.equal(accepts({ ...clipboard, text: "x".repeat(4096) }), true);
    for (const invalid of [{ v: 1, type: "clipboard" }, { ...clipboard, v: 2 }, { ...clipboard, extra: true },
      ...["", "x".repeat(4097), "with\rreturn", "with\u009fcontrol", "\ud800"].map(text => ({ ...clipboard, text }))]) {
      assert.equal(accepts(invalid), false);
    }
  });

  it("a broken vector copy fails with an error naming the path and the problem", () => {
    const broken = structuredClone(loadVectors("fingerprints"));
    delete broken.cases[1].fingerprint;
    broken.cases[2].sha256_hex = 42;
    const result = validator.validate("test-vectors.schema.json", "fingerprints_file", broken);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.startsWith("/cases/1 ") && e.includes("fingerprint")), result.errors.join("\n"));
    assert.ok(result.errors.some((e) => e.startsWith("/cases/2/sha256_hex ")), result.errors.join("\n"));
  });

  it("bridge fixtures allow only explicit webhook mirror kinds", () => {
    const file = structuredClone(loadVectors("bridge-json"));
    file.cases = [file.cases[0]];
    for (const kind of ["webhook_url_policy", "webhook_link_preview", "webhook_save_result", "webhook_delivery_report"]) {
      file.cases[0].kind = kind;
      assert.equal(validator.validate("test-vectors.schema.json", "bridge_json_file", file).ok, true);
    }
    for (const kind of ["webhook_other", "webhook_url_policy_extra", "webhook_link_preview_extra", "webhook_delivery_report_extra"]) {
      file.cases[0].kind = kind;
      assert.equal(validator.validate("test-vectors.schema.json", "bridge_json_file", file).ok, false);
    }
  });

  it("summary vector inputs are native-only, strict, and separately counted", () => {
    const file = structuredClone(loadVectors("webhook-requests"));
    const c = file.cases.find((x) => x.format === "native" && x.requests.length > 0);
    file.cases = [c];
    c.resend = true;
    c.summaries = [{ type: "steps", unit: "count", start: "2024-01-01T00:00:00Z", end: "2024-01-02T00:00:00Z", stat: "sum", value: 0 }];
    c.requests[0].groups = [];
    c.requests[0].summaries = 1;
    c.report.summaries = 1;
    const valid = () => validator.validate("test-vectors.schema.json", "webhook_requests_file", file).ok;
    assert.equal(valid(), true);
    c.summaries[0].extra = true;
    assert.equal(valid(), false);
    delete c.summaries[0].extra;
    c.summaries[0].stat = "min";
    assert.equal(valid(), false);
    c.summaries[0].stat = "avg";
    c.format = "csv";
    assert.equal(valid(), false);
    c.format = "native";
    c.requests[0].summaries = 0;
    assert.equal(valid(), false);
  });

  it("a broken types.json copy fails", () => {
    const broken = structuredClone(loadJson("types.json"));
    const water = broken.types.find((t) => t.name === "dietary_water");
    delete water.max;
    const result = validator.validate("types.schema.json", "types_file", broken);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("max")), result.errors.join("\n"));
  });

  it("types.json carries the read-only object kinds and the workout enums, and the schema guards them", () => {
    const doc = loadJson("types.json");
    const objectKinds = doc.types.filter((t) => !["quantity", "category"].includes(t.kind));
    assert.deepEqual(
      objectKinds.map((t) => t.name).sort(),
      ["activity_summary", "audiogram", "gad7_assessment", "heartbeat_series", "phq9_assessment", "state_of_mind", "workout_route"],
    );
    for (const t of objectKinds) assert.equal(t.write, false, t.name);
    assert.deepEqual(Object.keys(doc.workout.enums), ["event_type", "location", "swimming_location"]);
    const mutations = [
      (d) => { d.types.find((t) => t.name === "state_of_mind").write = true; },
      (d) => { delete d.types.find((t) => t.name === "workout_route").enums; },
      (d) => { d.types.find((t) => t.name === "audiogram").enums.side = []; },
      (d) => { d.types.find((t) => t.name === "audiogram").kind = "electrocardiogram"; },
      (d) => { delete d.workout.enums; },
    ];
    for (const mutate of mutations) {
      const broken = structuredClone(doc);
      mutate(broken);
      assert.equal(validator.validate("types.schema.json", "types_file", broken).ok, false, mutate.toString());
    }
  });

  it("an unknown schema ref throws", () => {
    assert.throws(() => validator.validate("types.schema.json", "no_such_def", {}), /unknown schema ref/);
  });
});

describe("schemas use no format keyword", () => {
  it("no schema has format in keyword position", () => {
    const schemas = loadSchemas();
    assert.deepEqual(schemas.map((schema) => schema.$id).sort(), [
      "envelope.schema.json",
      "inner-commands.schema.json",
      "inner-diagnostics.schema.json",
      "inner-sync.schema.json",
      "inner-system.schema.json",
      "messages.schema.json",
      "read-answer.schema.json",
      "system-event.schema.json",
      "test-vectors.schema.json",
      "types.schema.json",
      "units.schema.json",
    ].map((file) => SCHEMA_ID_BASE + file).sort());
    for (const schema of schemas) assert.deepEqual(formatKeywordPointers(schema), [], schema.$id);
  });

});
