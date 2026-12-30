import { demoCard, homeAction, water, waterCard } from "./actions.mjs";
import { buildPairUri, clean, generateKeys, isPublicKey, MEMBER_ID_RE, nowText, openEnvelope, PAIRING_ID_RE, publicPairCode, randomBytes, sealEnvelope, shortPairLink, uuidv7 } from "./protocol.mjs";

export const PAIR_STATUS_MS = 2_000;
export const PICK_WAIT_MS = 2_000;
export const PICK_GRACE_MS = 900_000;
const PAIR_LINK_TIMEOUT_MS = 5_000;
// The relay lifts the demo poll floor only this long after a phone joins.
const JOIN_GRACE_MS = 900_000;
export const POLL_MS = 5_000;
export const HUB_STATE_MS = 60_000;
export const MAX_SAMPLES = 500;
const MAX_BACKOFF_MS = 60_000;
const WRONG_PICK_NOTICE = "The iPhone picked the wrong code, or its pick arrived too late; the iPhone was removed. Start a new pairing to try again.";
const NO_PICK_NOTICE = "The demo did not receive a code pick from the iPhone in time; the iPhone was removed. Start a new pairing to try again.";
const ENDED_NOTICE = "Demo ended. The agent left the hub, so the iPhone shows it left. Nothing was kept in this tab.";

const relayError = (status, code, retryAfterS, details) => Object.assign(new Error(`relay ${status} ${code}`), { status, code, retryAfterS, details });

const openHome = (c) => c.feature === "home" && ["pending", "sent", "awaiting_user"].includes(c.state);
const homeCheck = (c) => c.feature === "home" && !c.widget;
const blocksHome = (code) => ["feature_off", "action_off", "cards_off", "plan_required"].includes(code);

function missingWidget(home) {
  const tiles = home?.tiles;
  if (!Array.isArray(tiles) || !tiles.every((tile) => typeof tile?.widget === "string")) return "steps";
  if (!tiles.some((tile) => tile.widget === "steps")) return "steps";
  return tiles.some((tile) => tile.widget === "sleep") ? null : "sleep";
}

const waterCardRequest = (c) => c.button === "water" && c.feature === "card";

function summaryRows(samples, summaries) {
  const validTime = (time) => typeof time === "string" && Number.isFinite(Date.parse(time))
    && new Date(time).toISOString().replace(".000Z", "Z") === time;
  const rows = new Map();
  for (const item of summaries) {
    if (typeof item?.type !== "string" || !/^[a-z][a-z0-9_]{1,63}$/.test(item.type)
      || typeof item.unit !== "string" || !item.unit.trim() || !Number.isFinite(item.value)
      || !["sum", "avg"].includes(item.stat) || !validTime(item.start) || !validTime(item.end)
      || Date.parse(item.end) <= Date.parse(item.start)) continue;
    const { type, unit, start, end, stat, value } = item;
    const key = `${type}|${start}|${end}`;
    rows.set(key, { key, type, unit: clean(unit), start, end, stat, value });
  }
  return [...Array.from(rows.values()).reverse().filter((row) => row.value !== 0), ...samples.filter((row) => !rows.has(row.key))];
}

function parseRetryAfter(header, details, at) {
  const value = header?.trim() ?? "";
  if (/^[0-9]{1,10}$/.test(value)) return Number(value);
  if (/^[A-Za-z]/.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - at) / 1000));
  }
  const seconds = details?.retry_after_s;
  return Number.isSafeInteger(seconds) && seconds >= 0 && Number.isSafeInteger(seconds * 1000) ? seconds : undefined;
}

function randomIndex(n) {
  const limit = 256 - (256 % n);
  for (;;) {
    const [byte] = randomBytes(1);
    if (byte < limit) return byte % n;
  }
}

function sampleRow(s) {
  const type = /^[a-z0-9_]{1,64}$/.test(s?.type) ? s.type : "unknown";
  const time = typeof s?.start === "string" ? s.start : typeof s?.date === "string" ? s.date : "";
  let value = "";
  if (typeof s?.value === "number" && Number.isFinite(s.value)) value = `${s.value}${typeof s.unit === "string" ? ` ${clean(s.unit)}` : ""}`;
  else if (typeof s?.value === "string") value = clean(s.value);
  else if (type === "workout" && typeof s.activity === "string") value = `${clean(s.activity)}${typeof s.duration_s === "number" ? `, ${Math.round(s.duration_s / 60)} min` : ""}`;
  else if (Array.isArray(s?.points)) value = `${s.points.length} points`;
  return { uuid: typeof s?.uuid === "string" ? s.uuid : "", type, time: clean(time), value };
}

export class DemoSession {
  constructor({ relay, name = "Syncky browser demo", fetch = (...a) => globalThis.fetch(...a), sleep, now = () => Date.now(), onChange = () => {} }) {
    Object.assign(this, { relay, name, fetchFn: fetch, now, onChange });
    this.sleep = sleep ?? (async (ms) => {
      const due = this.now() + ms;
      do {
        await new Promise((done) => setTimeout(done, Math.min(Math.max(0, due - this.now()), 2_147_483_647)));
      } while (!this.stopped && this.now() < due);
    });
    this.state = { phase: "idle", hubId: null, hubState: null, pairing: null, phone: null, samples: [], commands: [], countdown: null, notice: null, error: null };
    this.sequence = 0;
    this.lastSeq = 0;
    this.received = new Set();
    this.stopped = false;
  }

  emit(change) {
    if (this.state.phase === "ended") return;
    if (change.phone === null) {
      this.info = null;
      this.actions = [];
      this.previousEmoji = null;
      Object.assign(change, { commands: [], samples: [] });
    }
    Object.assign(this.state, change);
    this.onChange(this.state);
  }

  async call(method, path, body, keepalive = false, signal) {
    const headers = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json; charset=utf-8";
    let res;
    try {
      res = await this.fetchFn(`${this.relay}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), keepalive, cache: "no-store", credentials: "omit", ...(signal && { signal }) });
    } catch {
      throw relayError(0, "network_error");
    }
    if (path === "/v1/agents/register" && res.ok) {
      this.registrationReceivedAt = this.now();
    }
    const json = res.status === 204 ? null : await res.json().catch(() => undefined);
    if (this.state.phase === "ended") throw relayError(401, "invalid_token");
    if (res.ok && json !== undefined) return json;
    const retryAfterS = parseRetryAfter(res.headers.get("retry-after"), json?.details, this.now());
    throw relayError(res.status, typeof json?.error === "string" ? clean(json.error) : "relay_error", retryAfterS, json?.details);
  }

  async start() {
    this.emit({ phase: "starting" });
    try {
      this.registration = generateKeys().then(async (keys) => {
        if (this.stopped) return;
        this.keys = keys;
        const reg = await this.call("POST", "/v1/agents/register", { name: this.name, public_key: keys.pk, demo: true });
        if (!/^hub_[\w-]{22}$/.test(reg?.hub_id) || !MEMBER_ID_RE.test(reg.member_id) || !reg.token?.startsWith(`sk_${reg.hub_id}_`)) throw relayError(200, "invalid_response");
        Object.assign(this, { hubId: reg.hub_id, memberId: reg.member_id, token: reg.token });
        const endsAt = Date.parse(reg.demo_ends_at);
        if (!Number.isFinite(endsAt) || !Number.isFinite(reg.demo_remaining_s) || reg.demo_remaining_s < 0) throw relayError(201, "invalid_response");
        this.endsAt = this.registrationReceivedAt + reg.demo_remaining_s * 1000;
        this.clockSkew = endsAt - this.endsAt;
        this.tick();
        if (this.state.phase !== "ended") this.countdownTimer = setInterval(() => this.tick(), 1000);
      });
      await this.registration;
      if (this.stopped) return;
      this.emit({ hubId: this.hubId });
    } catch (err) {
      if (!this.stopped) return this.fail(err);
      return;
    }
    return this.run();
  }

  tick() {
    if (this.endsAt === undefined || this.state.phase === "ended") return;
    const seconds = Math.max(0, Math.ceil((this.endsAt - this.now()) / 1000));
    this.emit({ countdown: `Demo ends in ${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}` });
    if (seconds === 0) this.finish();
  }

  async newPairing() {
    const p = await this.call("POST", "/v1/pairings", { public: true });
    if (this.stopped) return;
    if (p?.public_join !== true) throw relayError(201, "pairing_public_unsupported");
    const pickUntil = Date.parse(p.expires_at) - this.clockSkew + PICK_GRACE_MS;
    if (!PAIRING_ID_RE.test(p.pairing_id) || p.hub_id !== this.hubId || !Number.isFinite(pickUntil)) throw relayError(201, "invalid_response");
    const input = { relay_base: this.relay, hub_id: this.hubId, pairing_id: p.pairing_id, agent_public_key: this.keys.pk, agent_name: this.name };
    let uri = buildPairUri(input);
    const short = await shortPairLink(input);
    const stored = short !== null && await this.call("POST", "/v1/pair-links", short.record, false, AbortSignal.timeout(PAIR_LINK_TIMEOUT_MS)).then((r) => typeof r?.expires_at === "string", (err) => (err.code === "invalid_token" ? Promise.reject(err) : false));
    if (stored) uri = short.uri;
    const { shown, choices } = await publicPairCode(this.hubId, p.pairing_id, this.keys.pk);
    if (this.stopped) return;
    const answer = choices[randomIndex(choices.length)];
    this.pick = null;
    this.pairing = { id: p.pairing_id, answer, pickUntil };
    this.emit({ phase: "pairing", phone: null, error: null, pairing: { uri, code: `${shown} ${answer}`, expiresAt: p.expires_at }, notice: null });
  }

  run() {
    if (!this.runner) this.runner = this.runLoop().finally(() => { this.runner = null; });
    return this.runner;
  }

  async runLoop() {
    let backoffMs = POLL_MS;
    while (!this.stopped) {
      let wait = POLL_MS;
      try {
        if (this.state.phase === "starting") {
          await this.checkHubState();
          if (this.stopped) return;
          await this.newPairing();
        }
        const phase = this.state.phase;
        if (phase === "pairing") wait = (await this.checkPairing()) ?? PAIR_STATUS_MS;
        else if (phase === "joined" || phase === "confirmed") {
          await this.poll();
          this.drain();
          if (!this.stopped && this.state.phase === "joined" && this.now() > this.pick.until) await this.removePhone(this.state.phone, NO_PICK_NOTICE);
          wait = this.state.phase === "joined" && this.now() + 2 * PICK_WAIT_MS < this.pick.joinedAt + JOIN_GRACE_MS ? PICK_WAIT_MS : POLL_MS;
        } else return;
        await this.checkHubState();
        backoffMs = POLL_MS;
        if (this.state.error && !["phone_left", "expired"].includes(this.state.phase)) this.emit({ error: null });
      } catch (err) {
        if (this.stopped) return;
        if (err.code === "invalid_token") return this.finish();
        if (err.status === 429) {
          wait = err.retryAfterS === undefined ? backoffMs : err.retryAfterS * 1000;
          backoffMs = Math.min(backoffMs * 2, MAX_BACKOFF_MS);
        } else if (err.status === 0 || err.status >= 500) wait = POLL_MS;
        else return this.fail(err);
        this.emit({ error: err.status === 429 ? `The relay asked to wait ${wait / 1000} s.` : "The relay is not reachable; retrying." });
      }
      if (!this.stopped) await this.sleep(wait);
    }
  }

  async checkHubState() {
    if (this.stopped || !this.token || this.now() < (this.nextHubStateAt ?? 0)) return;
    this.nextHubStateAt = this.now() + HUB_STATE_MS;
    const hub = await this.call("GET", "/v1/hub/state").catch((err) => {
      if (err.status === 429) {
        this.nextHubStateAt = 0;
        throw err;
      }
      return null;
    });
    if (this.stopped || !hub) return;
    const fields = ["state", "reason", "expires_at", "deleting_at", "notice"].flatMap((key) => {
      if (typeof hub[key] !== "string") return [];
      const value = hub[key].replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 500);
      return value ? [`${key}: ${value}`] : [];
    });
    this.emit({ hubState: fields.join(" · ") || null });
  }

  async checkPairing() {
    const pairing = this.pairing;
    const s = await this.call("GET", `/v1/pairings/${pairing.id}`);
    if (this.stopped || this.pairing !== pairing) return;
    if (s?.status === "completed") {
      if (!MEMBER_ID_RE.test(s.member_id) || !isPublicKey(s.public_key)) throw relayError(200, "invalid_response");
      const joinedAt = Date.parse(s.completed_at) - this.clockSkew;
      this.pick = { answer: pairing.answer, until: pairing.pickUntil, joinedAt: Number.isFinite(joinedAt) ? joinedAt : this.now() - PAIR_STATUS_MS };
      this.pairing = null;
      this.emit({ phase: "joined", pairing: { code: this.state.pairing.code }, phone: { id: s.member_id, pk: s.public_key, name: clean(s.device_name ?? "iPhone") } });
      return PICK_WAIT_MS;
    }
    if (s?.status !== "pending") {
      this.pairing = null;
      this.emit({ phase: "expired", pairing: null });
    }
    return null;
  }

  async sendInfo() {
    const info = this.info;
    if (!info || info.sending || this.now() < info.retryAt) return;
    info.sending = true;
    try {
      await this.call("POST", "/v1/messages", info.envelope, false, AbortSignal.timeout(POLL_MS));
      if (this.info === info) this.info = null;
    } catch (err) {
      if (this.info !== info) return;
      if (err.code === "unknown_recipient") this.info = null;
      info.retryAt = this.now() + (err.retryAfterS ?? 0) * 1000;
      info.sending = false;
    }
  }

  async poll() {
    this.sendInfo();
    for (;;) {
      const page = await this.call("GET", `/v1/messages?after=${this.lastSeq}&limit=100`);
      if (this.stopped) return;
      if (!Array.isArray(page?.messages)) throw relayError(200, "invalid_response");
      let done = this.lastSeq;
      for (const msg of page.messages) {
        if (!Number.isSafeInteger(msg?.seq) || msg.seq <= done) throw relayError(200, "invalid_response");
        if (!(await this.handle(msg))) break;
        if (this.stopped) return;
        done = msg.seq;
      }
      if (done > this.lastSeq) {
        await this.call("POST", "/v1/acks", { up_to_seq: done });
        this.lastSeq = done;
      }
      const held = done !== (page.messages.at(-1)?.seq ?? done);
      if (this.stopped || held || page.has_more !== true || page.messages.length === 0) return;
    }
  }

  // Returns false to stop before this message: data from a phone that has not picked the code is held, never acked.
  async handle(msg) {
    const phone = this.state.phone;
    const fromPhone = phone !== null && msg.from === phone.id;
    if (msg.kind === "system") return Object.hasOwn(msg, "access") || Object.hasOwn(msg, "diagnostics") ? true : this.handleSystem(msg);
    if (!fromPhone) return true;
    const confirmed = this.state.phase === "confirmed";
    if (msg.kind === "data" && !confirmed) return false;
    if (msg.kind === "control" && confirmed && !Object.hasOwn(msg, "access")) return true;
    const opened = await openEnvelope(msg, { hubId: this.hubId, memberId: this.memberId, sk: this.keys.sk, registry: { [phone.id]: phone.pk }, kind: msg.kind })
      .then(JSON.parse)
      .catch(() => null);
    if (this.stopped) return true;
    if (opened === null) return true;
    if (msg.kind === "control") return Object.hasOwn(msg, "access") || confirmed ? true : this.checkPick(phone, opened);
    if (!confirmed || msg.kind !== "data" || opened.v !== 1 || this.received.has(`${phone.pk}|${msg.msg_id}`)) return true;
    this.received.add(`${phone.pk}|${msg.msg_id}`);
    if (opened.type === "sync" && opened.device === msg.from) this.applySync(opened);
    if (opened.type === "home_result" && opened.version === 1) {
      if (typeof opened.failed?.reason === "string") this.ack({ ...opened, status: "rejected", detail: opened.failed.reason }, true);
      else if (Array.isArray(opened.results) && opened.results.length <= 1) this.ack({ ...opened, status: "applied" }, true);
    }
    return true;
  }

  async handleSystem(msg) {
    const b = msg.body ?? {};
    if (msg.event === "message_expired") {
      this.updateCommands((c) => (c.msgId && c.msgId === b.msg_id && ["pending", "sent", "awaiting_user", "uncertain"].includes(c.state) ? { state: "expired", reason: undefined } : null));
    }
    if (msg.event === "member_revoked" && this.state.phone?.id === b.member_id) {
      const members = (await this.call("GET", "/v1/members"))?.members;
      if (this.stopped) return true;
      if (Array.isArray(members) && !members.some((m) => m?.member_id === b.member_id)) {
        this.pick = null;
        this.emit({ phase: "phone_left", pairing: null, phone: null, notice: "The iPhone left the demo." });
      }
    }
    return true;
  }

  async checkPick(phone, inner) {
    if (inner?.v !== 1 || inner.type !== "pair_pick" || typeof inner.choice !== "string" || !/^[0-9]{3}$/.test(inner.choice) || Object.keys(inner).length !== 3) return true;
    this.pick.right ??= inner.choice === this.pick.answer && this.now() <= this.pick.until;
    if (!this.pick.right) {
      await this.removePhone(phone, WRONG_PICK_NOTICE);
      return true;
    }
    const envelope = await this.seal(phone, { v: 1, type: "confirmed" }, { kind: "control" });
    if (this.stopped) return true;
    const left = await this.call("POST", "/v1/messages", envelope).then(() => false, (err) => (err.code === "unknown_recipient" ? true : Promise.reject(err)));
    if (this.stopped) return true;
    this.pick = null;
    if (left) this.emit({ phase: "phone_left", pairing: null, phone: null, notice: "The iPhone left before the pairing was confirmed." });
    else {
      const info = await this.seal(phone, { v: 1, type: "agent_info", version: "1.0.0" }, { kind: "control" });
      if (this.stopped) return true;
      this.info = { envelope: info, retryAt: 0 };
      this.emit({ phase: "confirmed", pairing: null });
      this.sendInfo();
    }
    return true;
  }

  async removePhone(phone, notice) {
    await this.call("DELETE", `/v1/members/${phone.id}`).catch((err) => (err.code === "not_found" ? null : Promise.reject(err)));
    if (this.stopped) return;
    this.pick = null;
    this.emit({ phase: "phone_left", pairing: null, phone: null, notice });
  }

  applySync(inner) {
    const list = (x) => (Array.isArray(x) ? x : []);
    const rows = list(inner.samples).map(sampleRow);
    const summaries = list(inner.summaries);
    if (rows.length || summaries.length) {
      const samples = summaryRows([...rows.reverse(), ...this.state.samples], summaries);
      this.emit({ samples: samples.slice(0, MAX_SAMPLES) });
    }
    for (const ack of list(inner.acks)) this.ack(ack);
    this.reportActions(inner.actions);
  }

  reportActions(actions) {
    if (!Array.isArray(actions) || actions.length > 64 || !actions.every((name, i) =>
      typeof name === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(name) && (!i || actions[i - 1] < name))) return;
    const enabled = actions.filter((name) => !this.actions.includes(name));
    this.actions = actions;
    if (!actions.includes("card")) {
      this.updateCommands((c) => c.widget?.startsWith("card:") && c.state === "applied" ? { removed: true } : null);
    }
    for (const button of ["water", "demo"]) {
      const last = this.state.commands.findLast((c) => c.button === button && c.feature);
      const code = last?.detail ?? last?.reason;
      if (!["feature_off", "action_off", "cards_off"].includes(code)) continue;
      if (!enabled.includes(code === "cards_off" ? "card" : last.feature)) continue;
      if (waterCardRequest(last) || last.widget) this.queue(button, last.widget);
    }
  }

  ack(a, result = false) {
    const c = this.state.commands.find((item) => item.id === a?.command_id);
    if (!c?.id || (a.version !== undefined && a.version !== 1) || (result && c.feature !== "home")) return;
    if (result && a.status === "applied" && a.results.length !== (homeCheck(c) ? 0 : 1)) return;
    if (["not_sent", "deleted_by_user"].includes(c.state)) return;
    if (c.state === "rejected" && (!result || c.result)) return;
    if (!c.feature && a.status === "deleted_by_user") {
      this.updateCommands((item) => item === c ? { state: a.status } : null);
      if (c.state === "applied" && this.state.commands.some(waterCardRequest)) this.queue("water");
      return;
    }
    if (a.status === "awaiting_user" && c.feature === "home" && !openHome(c)) return;
    if (c.state === "applied") return;
    const code = (value) => typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value) ? value : "unknown";
    const reason = a.status !== "rejected" || a.reason === undefined ? undefined : code(a.reason);
    const detail = a.status !== "rejected" || a.detail === undefined ? undefined : code(a.detail);
    if (homeCheck(c)) {
      if (c !== this.state.commands.findLast((item) => item.button === "home")) return;
      if (c.state === "rejected" || c.state === "both_present") return;
      if (a.status === "applied" && !result) {
        this.updateCommands((item) => item === c ? { state: "waiting_snapshot" } : null);
      } else if (a.status === "applied" || a.status === "rejected") {
        const widget = missingWidget(a.status === "applied" ? a.home : null);
        const state = widget ? a.status : "both_present";
        this.updateCommands((item) => item === c ? { state, reason, detail, result } : null);
        if (widget && !blocksHome(detail ?? reason)) this.queue("home", widget);
      }
      return this.drain();
    }
    const already = c.feature === "home" && (detail ?? reason) === "already_on_home";
    const state = already && c.widget?.startsWith("card:") ? "applied" : a.status;
    if (!["applied", "rejected", "awaiting_user"].includes(state)) return;
    this.updateCommands((item) => item === c ? { state, reason, detail, result } : null);
    if (already && c.widget === "steps" && (c.detail ?? c.reason) !== "already_on_home") {
      this.queue("home", "sleep");
    }
    if (state === "applied" && !c.feature) this.queue("water");
    if (state === "applied" && c.feature === "card" && c.button === "demo") this.queue(c.button, `card:${c.button}`);
    this.drain();
  }

  queue(button, widget) {
    const feature = widget || button === "home" ? "home" : "card";
    const { commands } = this.state;
    if (feature === "home") {
      const last = commands.findLast((c) => c.button === button && c.feature === "home");
      if (last && (last.state === "queued" || openHome(last))) return;
      if (button !== "home" && last?.state === "applied" && !last.removed) return;
    } else if (button === "water" && commands.some((c) => waterCardRequest(c) && c.state === "queued")) return;
    this.emit({ commands: [...commands, { button, feature, widget, state: "queued" }] });
    return this.drain();
  }

  drain() {
    if (this.stopped || this.state.phase !== "confirmed") return;
    const { commands } = this.state;
    const ready = (c) => this.now() >= (c.retryAt ?? 0);
    const home = commands.find((c) => c.state === "queued" && c.feature === "home");
    const card = commands.find((c) => c.state === "queued" && c.feature === "card" && ready(c));
    if (home && ready(home) && !commands.some(openHome)) {
      return this.send(home.button, homeAction(home.widget), home);
    }
    if (card && !commands.some((c) => c.feature === "card" && c.state === "pending")) {
      return this.send(card.button, this.card(card.button), card);
    }
  }

  updateCommands(change) {
    let changed = false;
    const commands = this.state.commands.map((c) => {
      const update = change(c);
      if (update === null) return c;
      changed = true;
      return { ...c, ...update };
    });
    if (changed) this.emit({ commands });
  }

  seal(phone, inner, options) {
    return sealEnvelope({ hubId: this.hubId, from: this.memberId, sk: this.keys.sk, recipients: [{ member_id: phone.id, pk: phone.pk }], plaintext: JSON.stringify(inner), ...options });
  }

  write(button) {
    if (this.state.phase !== "confirmed" || !this.state.phone) return;
    if (button === "water") return this.send(button, water(nowText(this.now())));
    if (button === "home") {
      const last = this.state.commands.findLast((c) => c.button === button);
      return this.queue(button, last?.state === "waiting_snapshot" ? "steps" : undefined);
    }
    if (button === "demo") return this.queue(button);
  }

  card(button) {
    let body;
    if (button === "demo") {
      body = demoCard(this.previousEmoji);
      this.previousEmoji = body.summary;
    } else {
      const entries = this.state.commands.filter((c) => !c.feature && c.state === "applied").map((c) => c.at);
      body = waterCard(entries);
    }
    const card = { schema: 1, revision: this.sequence + 1, generated_at: nowText(this.now()), ...body };
    return { op: "action", type: "card", card };
  }

  async send(button, body, queued) {
    const phone = this.state.phone;
    const id = `c_${++this.sequence}`;
    const msgId = uuidv7(this.now());
    const feature = body.op === "action" ? body.type : undefined;
    const command = { id, button, msgId, feature, widget: body.changes?.[0].widget, at: body.start && Date.parse(body.start), state: "pending" };
    const { commands } = this.state;
    this.emit({ commands: queued ? commands.map((c) => c === queued ? command : c) : [...commands, command] });
    const inner = { v: 1, type: "commands", commands: [{ command_id: id, version: 1, ...body }] };
    try {
      const envelope = await this.seal(phone, inner, { msgId, feature });
      if (this.stopped || phone !== this.state.phone) return;
      await this.call("POST", "/v1/messages", envelope);
      this.updateCommands((c) => c === command ? { state: "sent" } : null);
    } catch (err) {
      const autoRetry = waterCardRequest(command) || feature === "home";
      if (err.status === 429 && autoRetry && this.state.commands.includes(command)) {
        const retryAt = this.now() + (err.retryAfterS ?? POLL_MS / 1000) * 1000;
        const keep = feature === "home" ? this.state.commands
          : this.state.commands.filter((c) => !(waterCardRequest(c) && c.state === "queued"));
        this.emit({ commands: keep.map((c) => c === command ? { ...queued, retryAt } : c) });
        return;
      }
      const retry = err.status === 429 ? err.retryAfterS ?? "a few" : undefined;
      const reason = retry !== undefined ? `rate_limited, retry in ${retry} s` : err.code;
      const state = err.status === 0 || err.status >= 500 || (err.status >= 200 && err.status < 300) ? "uncertain" : "not_sent";
      const date = err.details?.not_before;
      const parsed = reason === "feature_off" && typeof date === "string" ? Date.parse(date) : NaN;
      const opens = Number.isFinite(parsed) ? parsed : undefined;
      this.updateCommands((c) => c === command ? { state, reason, retry, opens } : null);
      if (homeCheck(command) && state === "not_sent" && !blocksHome(reason)) this.queue("home", "steps");
    }
    this.drain();
  }

  async pairAgain() {
    if (!["expired", "phone_left"].includes(this.state.phase) || this.repairing) return;
    this.repairing = true;
    try {
      await this.newPairing();
    } catch (err) {
      if (err.status === 429) return this.emit({ error: `The relay asked to wait ${err.retryAfterS ?? POLL_MS / 1000} s. Try again then.` });
      return this.fail(err);
    } finally {
      this.repairing = false;
    }
    return this.run();
  }

  end() {
    if (this.ending) return this.ending;
    if (this.state.phase === "ended") return;
    this.stopped = true;
    this.emit({ phase: "ending", pairing: null, phone: null, notice: null, error: null });
    this.ending = (async () => {
      try {
        await this.registration?.catch(() => {});
        if (this.token) await this.call("DELETE", "/v1/members/me", { purge: true });
        this.finish();
      } catch (err) {
        if (err.code === "invalid_token") return this.finish();
        this.emit({ phase: "leave_failed", error: "The relay did not confirm that the agent left. Press End demo to retry." });
      }
    })().finally(() => { this.ending = null; });
    return this.ending;
  }

  leaveOnUnload() {
    if (!this.token) return;
    this.stopped = true;
    this.unloading ??= this.call("DELETE", "/v1/members/me", { purge: true }, true).catch(() => null).finally(() => {
      this.token = null;
      this.unloading = null;
    });
    return this.unloading;
  }

  finish() {
    this.stopped = true;
    clearInterval(this.countdownTimer);
    this.keys = null;
    this.token = null;
    this.pairing = null;
    this.pick = null;
    this.emit({ phase: "ended", pairing: null, phone: null, samples: [], commands: [], error: null, notice: ENDED_NOTICE });
  }

  async fail(err) {
    const wait = err.status === 429 && err.retryAfterS ? ` Try again in ${Math.ceil(err.retryAfterS / 60)} min.` : "";
    this.stopped = true;
    await this.leaveOnUnload();
    this.keys = null;
    this.token = null;
    this.pairing = null;
    this.pick = null;
    this.emit({ phase: "error", pairing: null, phone: null, error: `The relay refused the demo (${err.code ?? "error"}).${wait}` });
  }
}
