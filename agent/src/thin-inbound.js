import { completeResponseWaits, maintainResponseWaits, sentCommand } from "./response-waits.js";
import { join } from "node:path";
import { LocalStateError } from "./config.js";
import { b64uDecode, isB64u } from "./encoding.js";
import { EnvelopeError } from "./thin-transport.js";
import { cipherEntries, createCipherFiles, readHomeState, updateHomeState, writeHomeState } from "./home-state.js";
import { appendInboxLocked, admissionInboxSequence, createInboxAdmission, refreshInboxAdmission, iterateInbox, inboxMetadata, INBOX_SEEN_RETENTION_MS, INBOX_SEEN_CLOCK_SKEW_MS, INBOX_SEEN_MAX_IDS, INBOX_SEEN_PROTECTED_MS, INBOX_SEEN_MAX_RECENT_IDS } from "./inbox.js";
import { isMemberId, isUuidV7, uuidv7, uuidv7Timestamp } from "./ids.js";
import { isPairChoice } from "./pair-code.js";
import { lastSyncReport } from "./sync-run.js";
import { isMessageSeq, MAX_MESSAGE_SEQ } from "./transport-time.js";
import { createThinPairing, validateMemberPairing } from "./thin-pairing.js";
import { retryHomeLock } from "./thin-lock.js";
import { recordPairingReply } from './pairing-access.js';
import { settleScopeRelease } from './scope-release.js';
import { reportedTargetIds, validActionTargets, cardLiveReport, validCardLive, validCardLimitsCapability, validCardDocumentsCapability, validCardVarsCapability, validCardCallCapability, validCardPagesCapability, validCardsCapability, validHomeStacksCapability, validReadTargets, validReportedActions } from './action-availability.js';
import { isUpdateRequest } from './self-update.js';
import { isAgentNameRequest, nameDue, nameSent, saveAgentName, savedAgentName, shownNameRevision } from './agent-name.js';
import { atomicPrivateWrite, privateDirectory, privateStat, removePrivateFile, syncDirectory, syncPrivateFile, withHomeLock } from "./protected-files.js";
import metadata from "../package.json" with { type: "json" };

export const THIN_HELD_LIMITS = Object.freeze({ rows: 2000, bytes: 64 * 1024 * 1024 });
const isPairProof = inner => inner?.type === "pair_proof" && inner.v === 1 && isB64u(inner.proof, { length: 32 });
const isPairPick = inner => inner?.type === "pair_pick" && inner.v === 1 && isPairChoice(inner.choice) && Object.keys(inner).length === 3;
const pairPickReceipt = Object.freeze({ v: 1, type: "pair_pick" });

function newerReport(record, seq, msgId) {
  return !isMessageSeq(seq) || record.seq > seq || msgId === undefined
    || uuidv7Timestamp(record.msg_id) > uuidv7Timestamp(msgId);
}

export function createThinInbound({ home, transport, self, relay, fs, now = () => new Date(), heldLimits = THIN_HELD_LIMITS, onRecord, version = metadata.version, retryStateLock = retryHomeLock }) {
  const options = { fs }, held = createCipherFiles(home, "held", options), outbox = createCipherFiles(home, "outbox", options), pairing = createThinPairing(home, { fs, now });
  const poison = code => ({ status: "poison", code });
  function emit(record) {
    onRecord?.(["question_answer", "home_result", "agent_name"].includes(record.type) ? { ...record, inner: undefined } : record);
  }
  function check({ signal, deadline = Infinity } = {}) {
    signal?.throwIfAborted();
    if (now().getTime() >= deadline) throw new LocalStateError("timeout", "receive deadline reached");
  }
  const locked = (operation, context) => retryStateLock(() => { check(context); return operation(); });
  const mutate = (change, context) => locked(() => updateHomeState(home, change, options), context);
  async function trimHeld(context) {
    if (!(await locked(() => cipherEntries(home, "held", options), context)).length) {
      if (privateStat(join(home, "held"), { ...options, directory: true, optional: true })) syncDirectory(join(home, "held"), options);
      return { dropped: [], entries: [] };
    }
    return locked(() => withHomeLock(home, () => {
      syncDirectory(join(home, "held"), options);
      const state = readHomeState(home, options), entries = cipherEntries(home, "held", options), groups = new Map(), dropped = [];
      for (const entry of entries) {
        const id = entry.from ?? entry.held_member;
        if (entry.kind === "system" || entry.legacy_state === "new" || state.members[id]?.state !== "joined") continue;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(entry);
      }
      for (const [id, entries] of groups) {
        let bytes = entries.reduce((total, e) => total + Buffer.byteLength(e.body), 0), count = entries.length;
        for (const entry of entries) {
          if (count <= heldLimits.rows && bytes <= heldLimits.bytes) break;
          dropped.push({ ...entry, member_id: id }); count--; bytes -= Buffer.byteLength(entry.body);
        }
      }
      if (dropped.length) {
        const events = state.transport.events ?? [];
        for (const e of dropped) if (!events.some(prior => prior.seq === e.seq && prior.code === "held_overflow")) {
          events.push({ seq: e.seq, member_id: e.member_id, status: "poison", code: "held_overflow" });
        }
        state.transport.events = events.slice(-100);
        writeHomeState(home, state, options);
        for (const entry of dropped) removePrivateFile(join(home, "held", `${entry.msg_id}.json`), options);
      }
      const removed = new Set(dropped.map(entry => entry.msg_id));
      return { dropped, entries: entries.filter(entry => !removed.has(entry.msg_id)) };
    }, options), context);
  }
  const bindingOf = record => `${record.from}:${record.public_key}`;
  function trusted(state, record) {
    const member = state.members[record.from];
    return member?.public_key === record.public_key && !member.pick_failed && (member.state === "confirmed" || member.state === "joined" && !member.proof_invalidated)
      && ![true, "1"].includes(state.transport.hub_revoked) && ![true, "1"].includes(state.transport.hub_deleted);
  }
  function seenIds(state, record, receivedAt) {
    const seen = state.transport.inbox_seen ??= {}, at = Math.max(state.transport.inbox_seen_at ?? 0, receivedAt, now().getTime());
    state.transport.inbox_seen_at = at;
    const ageFloor = at - INBOX_SEEN_RETENTION_MS - INBOX_SEEN_CLOCK_SKEW_MS;
    const floors = state.transport.inbox_seen_floor ?? {}, ahead = state.transport.inbox_seen_ahead ?? {};
    const floor = binding => Math.max(floors[binding] ?? -1, ageFloor);
    for (const [binding, range] of Object.entries(ahead)) if (range[1] <= floor(binding)) delete ahead[binding];
    if (!Object.keys(ahead).length) delete state.transport.inbox_seen_ahead;
    for (const [binding, ids] of Object.entries(seen)) {
      const cutoff = floor(binding);
      for (const id of Object.keys(ids)) if (uuidv7Timestamp(id) <= cutoff) delete ids[id];
      if (!Object.keys(ids).length) delete seen[binding];
    }
    const binding = bindingOf(record), ids = seen[binding] ??= {};
    const mint = uuidv7Timestamp(record.msg_id), range = ahead[binding];
    const stale = mint <= floor(binding) || (ids[record.msg_id] === undefined && !!range && mint >= range[0] && mint <= range[1]);
    return { ids, count: Object.keys(ids).length, stale };
  }
  function trimSeenIds(state, record) {
    const binding = bindingOf(record), ids = state.transport.inbox_seen[binding];
    const keys = Object.keys(ids);
    if (keys.length <= INBOX_SEEN_MAX_IDS) return;
    const at = state.transport.inbox_seen_at, cutoff = at - INBOX_SEEN_PROTECTED_MS;
    const times = keys.map(id => ({ id, mint: uuidv7Timestamp(id) })).sort((a, b) => a.mint - b.mint);
    const floor = Math.min(times[times.length - INBOX_SEEN_MAX_IDS - 1].mint, cutoff - 1);
    let count = keys.length;
    if (times[0].mint <= floor) {
      (state.transport.inbox_seen_floor ??= {})[binding] = Math.max(state.transport.inbox_seen_floor?.[binding] ?? -1, floor);
      for (const { id, mint } of times) {
        if (mint > floor) break;
        delete ids[id]; count--;
      }
      const ahead = state.transport.inbox_seen_ahead;
      if (ahead?.[binding]?.[1] <= floor) {
        delete ahead[binding];
        if (!Object.keys(ahead).length) delete state.transport.inbox_seen_ahead;
      }
    }
    if (count < INBOX_SEEN_MAX_RECENT_IDS) return;
    const range = state.transport.inbox_seen_ahead?.[binding];
    let low = range?.[0] ?? Infinity, high = range?.[1] ?? -1;
    for (let i = times.length - 1, freed = 0; i >= 0 && freed < INBOX_SEEN_MAX_IDS; i--) {
      const { id, mint } = times[i];
      if (mint <= at) break;
      if (ids[id] >= cutoff) continue;
      low = Math.min(low, mint); high = Math.max(high, mint);
      delete ids[id]; freed++;
    }
    if (high >= 0) (state.transport.inbox_seen_ahead ??= {})[binding] = [low, high];
  }
  function admitPairingControl(state, { inner, from, kind, accepted_at }) {
    if (kind === "control" && isPairPick(inner)) {
      return pairing.confirmPickInState(state, from, inner.choice, new Date(accepted_at)) ? null : "pair_pick_wrong";
    }
    if (kind === "control" && isPairProof(inner)) {
      return pairing.confirmProofInState(state, from, inner.proof, new Date(accepted_at)) ? null : "pair_proof_invalid";
    }
    return "unknown_sender";
  }
  function applyRecord(state, record) {
    const { inner, from, public_key, seq, accepted_at } = record, member = state.members[from];
    if (member.state === "joined") {
      if (record.kind === "control" && inner.type === "pair_pick" && inner.v === 1 && Object.keys(inner).length === 2) {
        // Only a verified match creates a receipt, so recovery needs no copy of the answer.
        const answer = state.pairings[member.pairing_id]?.pick_answer;
        if (!pairing.confirmPickInState(state, from, answer, new Date(accepted_at))) return false;
      } else {
        if (!isPairProof(inner)) throw new LocalStateError("invalid_state", "inbox sender is unconfirmed");
        if (!pairing.confirmProofInState(state, from, inner.proof, new Date(accepted_at))) return false;
      }
    }
    if (inner.type === "access_reply") recordPairingReply(state, from, public_key, inner);
    if (record.kind === "control" && member.role === "device" && isUpdateRequest(inner)) member.update_request = { ref: inner.request_ref, state: "requested" };
    if (record.kind === "control" && member.state === "confirmed" && member.role === "device" && isAgentNameRequest(inner)) {
      const saved = savedAgentName(home, options).rev ?? 0, prior = state.transport.agent_name_request;
      // The cap uses the admission time, so a request that waits cannot pass a later local rename.
      const rev = Math.max(saved + 1, Math.min(inner.rev, accepted_at));
      if (inner.rev >= saved && rev >= (prior?.rev ?? 0)) state.transport.agent_name_request = { name: inner.name, rev };
      delete member.agent_name_shown;
      delete member.agent_name_sent;
    }
    completeResponseWaits(state, from, public_key, inner, accepted_at, record);
    if (inner.type === "unpair" && inner.v === 1 && ["user", "reset", "replaced", "delete_relay_data"].includes(inner.reason)) {
      member.unpair_reason ??= inner.reason; delete member.action_targets; delete member.read_targets; delete member.target_ids; delete member.cards; delete member.card_live; delete member.card_pages; delete member.card_documents; delete member.card_vars; delete member.card_call; delete member.card_limits; delete member.home_stacks; delete member.removed_cards; maintainResponseWaits(state, accepted_at);
    }
    if (inner.type === "sync" && inner.scope && typeof inner.scope === "object") {
      const valid = side => side === "all" || side === "none" || (Array.isArray(side) && side.length <= 1000 && side.every(v => typeof v === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(v)));
      if (valid(inner.scope.read) && valid(inner.scope.write)) member.scope = { read: inner.scope.read, write: inner.scope.write, seq };
    }
    if (inner.type === "sync" && member.role === "device" && member.state === "confirmed" && member.unpair_reason == null
      && newerReport(record, member.last_sync_seq, member.last_sync_msg_id)) {
      const report = lastSyncReport(inner.run, record.received_at);
      if (report) {
        member.last_sync = report;
        member.last_sync_seq = seq;
        member.last_sync_msg_id = record.msg_id;
      }
    }
    if (inner.type === "sync" && member.role === "device" && validReportedActions(inner.actions)
      && newerReport(record, member.actions_seq, member.actions_msg_id)) {
      member.actions = inner.actions;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardsCapability(inner.cards)) member.cards = inner.cards;
      else delete member.cards;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardLive(inner.card_live)) member.card_live = cardLiveReport(inner.card_live);
      else delete member.card_live;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardPagesCapability(inner.card_pages)) member.card_pages = inner.card_pages;
      else delete member.card_pages;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardDocumentsCapability(inner.card_documents)) member.card_documents = inner.card_documents;
      else delete member.card_documents;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardVarsCapability(inner.card_vars)) member.card_vars = inner.card_vars;
      else delete member.card_vars;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardCallCapability(inner.card_call)) member.card_call = inner.card_call;
      else delete member.card_call;
      if (member.unpair_reason == null && inner.actions.includes("card") && validCardLimitsCapability(inner.card_limits)) member.card_limits = inner.card_limits;
      else delete member.card_limits;
      if (member.unpair_reason == null && inner.actions.includes("home") && validHomeStacksCapability(inner.home_stacks)) member.home_stacks = inner.home_stacks;
      else delete member.home_stacks;
      member.actions_seq = seq;
      member.actions_msg_id = record.msg_id;
      if (member.unpair_reason == null && validActionTargets(inner.action_targets)) member.action_targets = inner.action_targets;
      else delete member.action_targets;
      const readTargets = member.unpair_reason == null && validReadTargets(inner.read_targets)
        ? Object.fromEntries(Object.entries(inner.read_targets).filter(([kind]) => inner.actions.includes(kind))) : {};
      if (Object.keys(readTargets).length > 0) member.read_targets = readTargets;
      else delete member.read_targets;
      const targetIds = reportedTargetIds(inner.target_ids, member);
      if (targetIds) member.target_ids = targetIds;
      else delete member.target_ids;
    }
    const shown = inner.type === "sync" && member.role === "device" ? shownNameRevision(inner.agent_name) : undefined;
    if (shown !== undefined) member.agent_name_shown = shown;
    if (inner.type === "sync" && member.scope_release && !["applied", "failed"].includes(member.scope_release.state)) {
      settleScopeRelease(member, seq, cipherEntries(home, "outbox", options), accepted_at);
    }
    if (inner.type === "sync" && inner.more === false && state.transport.fast_poll?.devices) {
      state.transport.fast_poll.devices = state.transport.fast_poll.devices.filter(id => id !== from);
    }
    return true;
  }
  function* tail(state, view) {
    const legacy = state.transport.inbox_committed_cursor === undefined;
    if (legacy) {
      if (view) refreshInboxAdmission(home, view, options);
      state.transport.inbox_committed_cursor = view ? view.legacy : Math.max(-1, ...inboxMetadata(home, options).map(({ index }) => index.legacy));
    }
    for (const line of iterateInbox(home, { ...options, view, refresh: !legacy, afterSeq: state.transport.inbox_committed_cursor })) {
      if (line.record.msg_id !== undefined) yield line;
    }
  }
  function reconcileState(state, emitted, limit = Infinity, view) {
    let count = 0;
    for (const { record, name } of tail(state, view)) {
      syncPrivateFile(join(home, "inbox", name), options);
      if (trusted(state, record)) {
        const { ids, stale } = seenIds(state, record, record.accepted_at);
        if (!stale && ids[record.msg_id] === undefined) {
          if (applyRecord(state, record)) {
            ids[record.msg_id] = state.transport.inbox_seen_at; trimSeenIds(state, record); emitted.push(record);
          }
        }
      }
      state.transport.inbox_committed_cursor = record.cursor;
      if (++count >= limit) break;
    }
    return count;
  }
  async function reconcile(context) {
    for (;;) {
      const emitted = [];
      const count = await locked(() => {
        emitted.length = 0;
        const state = readHomeState(home, options), rows = tail(state);
        try { if (rows.next().done) return 0; } finally { rows.return(); }
        return updateHomeState(home, s => reconcileState(s, emitted, 128), options);
      }, context);
      for (const record of emitted) emit(record);
      if (count < 128) return;
    }
  }
  async function admit(record, innerText, context) {
    const emitted = [];
    const result = await mutate(state => {
      emitted.length = 0;
      const view = createInboxAdmission({ legacy: state.transport.inbox_committed_cursor === undefined, usesReplayState: true });
      reconcileState(state, emitted, Infinity, view);
      if (!trusted(state, record)) return poison("unknown_sender");
      const receipt = record.type === "pair_pick" ? { ...record, inner: pairPickReceipt } : record;
      admissionInboxSequence(home, receipt, { ...options, view });
      record = { ...record, accepted_at: now().getTime() };
      const { ids, count, stale } = seenIds(state, record, record.accepted_at), at = state.transport.inbox_seen_at;
      if (stale) return poison("expired");
      if (ids[record.msg_id] !== undefined) {
        const existing = admissionInboxSequence(home, receipt, { ...options, view });
        if (existing) syncPrivateFile(join(home, "inbox", existing.name), options);
        ids[record.msg_id] = Math.max(ids[record.msg_id], at);
        return { status: "duplicate", type: record.type };
      }
      if (count >= INBOX_SEEN_MAX_RECENT_IDS) {
        trimSeenIds(state, record);
        if (Object.keys(ids).length >= INBOX_SEEN_MAX_RECENT_IDS) throw new LocalStateError("inbox_seen_limit", "sender replay protection capacity reached");
      }
      if (state.members[record.from].state === "joined") {
        const error = admitPairingControl(state, record);
        if (error) return poison(error);
      } else if (record.type === "pair_pick") return poison("unknown_sender");
      if (record.type === "clipboard" && record.inner.source === "request"
        && !sentCommand(state.transport, state.members[record.from], record.inner, () => cipherEntries(home, "outbox", options))) {
        return poison("inner_invalid");
      }
      const appended = appendInboxLocked(home, { ...receipt, accepted_at: record.accepted_at },
        { ...options, innerText: record.type === "pair_pick" ? undefined : innerText, view }), accepted = appended.record;
      if (accepted.msg_id !== undefined && accepted.cursor > state.transport.inbox_committed_cursor) {
        applyRecord(state, accepted); emitted.push(accepted);
      }
      ids[record.msg_id] = Math.max(accepted.accepted_at ?? at, at);
      trimSeenIds(state, record);
      state.transport.inbox_committed_cursor = Math.max(state.transport.inbox_committed_cursor, accepted.cursor ?? accepted.seq);
      return { status: "stored", type: record.type };
    }, context);
    for (const accepted of emitted) emit(accepted);
    return result;
  }
  async function queueConfirmations(context) {
    check(context);
    const state = await locked(() => readHomeState(home, options), context);
    for (const member of Object.values(state.members).filter(m => m.state === "confirmed" && m.confirmation)) {
      const pending = member.confirmation;
      let entry = (await locked(() => outbox.list(), context)).find(e => e.msg_id === pending.msg_id);
      if (!entry) {
        const envelope = await locked(() => transport.sealMessage({ hubId: state.identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
          recipients: [{ memberId: member.member_id, publicKey: b64uDecode(member.public_key) }], innerText: '{"v":1,"type":"confirmed"}', msgId: pending.msg_id, createdAt: pending.created_at }), context);
        entry = await locked(() => ({ msg_id: envelope.msg_id, kind: envelope.kind, type: "confirmed", to: [member.member_id], lane: transport.lane(envelope), body: transport.serialize(envelope), state: "pending", attempts: 0, next_attempt_at: 0 }), context);
      }
      await locked(() => withHomeLock(home, () => {
        const current = readHomeState(home, options);
        if (current.members[member.member_id]?.confirmation?.msg_id !== pending.msg_id) return;
        const prior = cipherEntries(home, "outbox", options).find(e => e.msg_id === pending.msg_id);
        if (prior) syncPrivateFile(join(home, "outbox", `${prior.msg_id}.json`), options);
        else {
          privateDirectory(join(home, "outbox"), options);
          atomicPrivateWrite(join(home, "outbox", `${entry.msg_id}.json`), JSON.stringify(entry) + "\n", options);
        }
        delete current.members[member.member_id].confirmation;
        writeHomeState(home, current, options);
      }, options), context);
    }
  }
  async function queueAgentInfo(context) {
    const eligible = (state, member) => member?.role === "device" && member.state === "confirmed" && member.unpair_reason == null
      && member.agent_info_version !== version && ![true, "1"].includes(state.transport.hub_revoked) && ![true, "1"].includes(state.transport.hub_deleted);
    const matches = (entry, id) => entry.type === "agent_info" && entry.agent_version === version && entry.to?.length === 1 && entry.to[0] === id;
    const state = await locked(() => readHomeState(home, options), context);
    for (const member of Object.values(state.members).filter(m => eligible(state, m))) {
      check(context);
      let entry = (await locked(() => outbox.list(), context)).find(e => matches(e, member.member_id));
      if (!entry) {
        const at = now();
        const envelope = await locked(() => transport.sealMessage({ hubId: state.identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
          recipients: [{ memberId: member.member_id, publicKey: b64uDecode(member.public_key) }],
          innerText: JSON.stringify({ v: 1, type: "agent_info", version }), msgId: uuidv7({ now: () => at.getTime() }), createdAt: at.toISOString() }), context);
        entry = await locked(() => ({ msg_id: envelope.msg_id, kind: envelope.kind, type: "agent_info", agent_version: version, to: [member.member_id], lane: transport.lane(envelope), body: transport.serialize(envelope), state: "pending", attempts: 0, next_attempt_at: 0 }), context);
      }
      await locked(() => withHomeLock(home, () => {
        const current = readHomeState(home, options);
        if (!eligible(current, current.members[member.member_id])) return;
        const prior = cipherEntries(home, "outbox", options).find(e => matches(e, member.member_id));
        if (prior) syncPrivateFile(join(home, "outbox", `${prior.msg_id}.json`), options);
        else {
          privateDirectory(join(home, "outbox"), options);
          atomicPrivateWrite(join(home, "outbox", `${entry.msg_id}.json`), JSON.stringify(entry) + "\n", options);
        }
        current.members[member.member_id].agent_info_version = version;
        writeHomeState(home, current, options);
      }, options), context);
    }
  }
  async function applyAgentName(context) {
    if (!(await locked(() => readHomeState(home, options).transport.agent_name_request, context))) return;
    await locked(() => withHomeLock(home, () => {
      const state = readHomeState(home, options), request = state.transport.agent_name_request;
      if (!request) return;
      if (request.rev > (savedAgentName(home, options).rev ?? 0)) {
        // A config file that cannot be replaced must not stop receiving.
        try {
          saveAgentName(home, request.name, { ...options, requestedRevision: request.rev });
          syncDirectory(home, options);
        } catch {}
      }
      delete state.transport.agent_name_request;
      writeHomeState(home, state, options);
    }, options), context);
  }
  async function queueAgentName(context) {
    const { name, rev } = await locked(() => savedAgentName(home, options), context);
    if (rev === undefined) return false;
    let queued = false;
    const eligible = (state, member) => member?.role === "device" && member.state === "confirmed" && member.unpair_reason == null
      && nameDue(member, rev, now().getTime()) && ![true, "1"].includes(state.transport.hub_revoked) && ![true, "1"].includes(state.transport.hub_deleted);
    const state = await locked(() => readHomeState(home, options), context);
    for (const member of Object.values(state.members).filter(m => eligible(state, m))) {
      check(context);
      const at = now();
      const envelope = await locked(() => transport.sealMessage({ hubId: state.identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
        recipients: [{ memberId: member.member_id, publicKey: b64uDecode(member.public_key) }],
        innerText: JSON.stringify({ v: 1, type: "agent_name", name, rev }), msgId: uuidv7({ now: () => at.getTime() }), createdAt: at.toISOString() }), context);
      const entry = await locked(() => ({ msg_id: envelope.msg_id, kind: envelope.kind, type: "agent_name", name_rev: rev, to: [member.member_id], lane: transport.lane(envelope), body: transport.serialize(envelope), state: "pending", attempts: 0, next_attempt_at: 0 }), context);
      await locked(() => withHomeLock(home, () => {
        const current = readHomeState(home, options), target = current.members[member.member_id];
        if (!eligible(current, target) || savedAgentName(home, options).rev !== rev) return;
        for (const prior of cipherEntries(home, "outbox", options)) {
          if (prior.type !== "agent_name" || prior.to?.[0] !== member.member_id || prior.state !== "pending" || (prior.lease_until ?? 0) > at.getTime()) continue;
          atomicPrivateWrite(join(home, "outbox", `${prior.msg_id}.json`), JSON.stringify({ ...prior, state: "failed", code: "send_failed" }) + "\n", options);
        }
        privateDirectory(join(home, "outbox"), options);
        atomicPrivateWrite(join(home, "outbox", `${entry.msg_id}.json`), JSON.stringify(entry) + "\n", options);
        target.agent_name_sent = nameSent(target, rev, at.getTime());
        queued = true;
        writeHomeState(home, current, options);
      }, options), context);
    }
    return queued;
  }
  async function system(message, context) {
    const body = message.body ?? {}, id = body.member_id;
    if (["hub_suspended", "hub_resumed", "hub_deleting"].includes(message.event)) {
      await mutate(s => { s.transport.hub_state_refresh = true; s.transport.hub_state_revision = (s.transport.hub_state_revision ?? 0) + 1; }, context);
      return { status: "metadata", code: "relay_event" };
    }
    if (!["member_joined", "member_revoked"].includes(message.event) || !isMemberId(id)) return { status: "metadata", code: "relay_event" };
    if (!relay?.listMembers) throw new LocalStateError("invalid_response", "member reconciliation is required");
    let listed;
    try { listed = await relay.listMembers({ retry: false, ...context }); }
    catch (e) {
      if (e.code !== "invalid_token" || id !== self.memberId) throw e;
      listed = { members: [] };
    }
    check(context);
    if (!Array.isArray(listed?.members) || listed.members.some(m => !isMemberId(m?.member_id))) throw new LocalStateError("invalid_response", "invalid member reconciliation");
    const member = listed.members.find(m => m.member_id === id);
    if (message.event === "member_joined" && member?.role === "device" && member.public_key === body.public_key && isB64u(member.public_key, { length: 32 })) {
      validateMemberPairing(body); validateMemberPairing(member);
      await locked(() => pairing.join({ ...member, pairing_id: member.pairing_id ?? body.pairing_id }, { verified: true }), context);
    }
    if (message.event === "member_revoked" && !member) {
      await releaseHeld({ ...context, beforeHeld: context.heldId ?? null });
      if (id === self.memberId) await mutate(s => { s.transport.hub_revoked = true; }, context);
      else if ((await locked(() => readHomeState(home, options), context)).members[id]) await locked(() => pairing.revoke(id), context);
    }
    return { status: "metadata", code: "relay_event" };
  }
  async function receive(message, { receivedAt = now().toISOString(), releasing = false, heldId, signal, deadline } = {}) {
    const context = { signal, deadline, heldId }; check(context);
    await reconcile(context);
    if (!isMessageSeq(message?.seq)) return poison("malformed");
    if (message.kind === "system") return (await locked(() => transport.hasMarker(message), context)) ? poison("malformed") : system(message, context);
    const { seq, ...envelope } = message;
    if (!isUuidV7(envelope.msg_id) || (await locked(() => transport.validateShape(envelope, { caller: envelope.from, allowUnknown: true }), context)).status !== 201) return poison("malformed");
    const state = await locked(() => readHomeState(home, options), context), member = state.members[envelope.from];
    if (!member || member.pick_failed || ["revoked", "rejected"].includes(member.state) || [true, "1"].includes(state.transport.hub_revoked) || [true, "1"].includes(state.transport.hub_deleted)) return poison("unknown_sender");
    let parsed;
    if (member.state === "joined") {
      if (envelope.kind === "control" && !member.proof_invalidated) {
        try { parsed = await locked(() => transport.receive({ envelope, hubId: state.identity.hub_id, self, senderKeyOf: id => id === member.member_id ? b64uDecode(member.public_key) : null }), context); }
        catch (e) { if (!(e instanceof EnvelopeError)) throw e; }
      }
      if (isPairProof(parsed?.inner) || isPairPick(parsed?.inner)) {
        const result = await admit({ seq, msg_id: envelope.msg_id, public_key: member.public_key, from: envelope.from,
          kind: envelope.kind, type: parsed.inner.type, received_at: receivedAt, inner: parsed.inner }, parsed.innerText, context);
        if (result.status === "stored") await releaseHeld({ ...context, beforeHeld: heldId ?? null });
        return result;
      }

      await locked(() => {
        const prior = held.list().find(e => e.msg_id === envelope.msg_id), body = transport.serialize(envelope);
        if (prior && ((prior.body !== body && transport.serialize(JSON.parse(prior.body)) !== body) || prior.from !== envelope.from)) throw new LocalStateError("invalid_state", "held envelope conflict");
        held.put(prior ?? { msg_id: envelope.msg_id, seq, from: envelope.from, kind: envelope.kind, body, received_at: receivedAt });
        if (prior?.legacy_state === "new") held.update(prior.msg_id, { legacy_state: "held" });
      }, context);
      if ((await trimHeld(context)).dropped.some(e => e.msg_id === envelope.msg_id)) return poison("held_overflow");
      return { status: "held", code: "held_unconfirmed" };
    }
    try {
      const key = await locked(() => pairing.trustedKey(envelope.from), context);
      parsed = await locked(() => transport.receive({ envelope, hubId: state.identity.hub_id, self,
        senderKeyOf: id => id === envelope.from && key ? b64uDecode(key) : null }), context);
    } catch (e) { if (e instanceof EnvelopeError) return poison(e.code); throw e; }
    check(context);
    const { inner, innerText } = parsed;
    const fresh = (await locked(() => readHomeState(home, options), context)).members[envelope.from];
    if (fresh?.state !== "confirmed" || fresh.public_key !== member.public_key) return poison("unknown_sender");
    const result = await admit({ seq, msg_id: envelope.msg_id, public_key: member.public_key, from: envelope.from,
      kind: envelope.kind, type: inner.type, received_at: receivedAt, inner }, innerText, context);
    return result.status === "stored" ? { ...result, releasing } : result;
  }

  async function releaseHeld({ beforeHeld, signal, deadline } = {}) {
    const context = { signal, deadline };
    await reconcile(context);
    await queueConfirmations(context);
    await queueAgentInfo(context);
    const { entries } = await trimHeld(context);
    for (const entry of entries) {
      check(context);
      if (entry.msg_id === beforeHeld) break;
      const state = await locked(() => readHomeState(home, options), context), member = state.members[entry.from];
      if (entry.kind !== "system" && entry.legacy_state !== "new" && member?.state === "joined") continue;
      let message, result;
      try { message = JSON.parse(entry.body); }
      catch { result = poison("malformed"); }
      const seq = Math.min(entry.seq, MAX_MESSAGE_SEQ);
      result ??= await receive({ ...message, seq }, { ...context, receivedAt: entry.received_at ?? now().toISOString(), releasing: true, heldId: entry.msg_id });
      if (result.status === "held") continue;
      if (["poison", "metadata"].includes(result.status)) await mutate(s => {
        s.transport.events = [...(s.transport.events ?? []).filter(e => e.seq !== seq), { seq, status: result.status, code: result.code }].slice(-100);
      }, context);
      await locked(() => held.remove(entry.msg_id), context);
    }
    if (beforeHeld !== undefined) return false;
    await applyAgentName(context);
    return queueAgentName(context);
  }
  const holdsSystemMessage = context => locked(() => held.list().some(entry => entry.kind === "system"), context);
  async function removeFailedPicks(context) {
    const state = await locked(() => readHomeState(home, options), context);
    for (const member of Object.values(state.members)) {
      if (member.state !== "joined" || !member.pick_failed) continue;
      check(context);
      try { await relay.revokeMember(member.member_id, { ...context, attempts: 1 }); }
      catch (err) { if (err.status !== 404) throw err; }
      await locked(() => {
        if (readHomeState(home, options).members[member.member_id]?.state === "joined") {
          pairing.revoke(member.member_id, { rejected: true });
        }
      }, context);
    }
  }
  return { receive, releaseHeld, holdsSystemMessage, reconcile, removeFailedPicks, queueAgentName };
}
