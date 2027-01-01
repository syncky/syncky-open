import { CONFIG_ENV, POLL_INTERVAL_MIN_S, POLL_INTERVAL_MAX_S } from './config.js';
import { HOME_STATUS_PER_HOUR, MAX_CARD_BYTES, MAX_HOME_CHANGES, MAX_STORED_CARD_BYTES } from './home-limits.generated.js';
export const PAIRING_SIZE_HINT = 'Use fewer types in this pairing, then request the rest with send --type access_request after confirmation.';
export const ACCESS_SIZE_HINT = 'The request or largest possible reply exceeds the 131072-byte access envelope limit. Send fewer types per request. Update Syncky on the phone before sending requests above 4096 bytes.';
export const DIAGNOSTICS_TTL_HINT = 'A diagnostics request requires a 24-hour lifetime. Set expires_at exactly 24 hours after created_at.';
export const ACCESS_RELAY_HINT = 'This relay rejected the larger access request. Reduce the requested types so the encrypted request fits 4096 bytes, or contact Syncky support.';
export const LARGE_ACCESS_ACCEPTED_NOTICE = 'Syncky 0.1.5 drops access requests above 4096 bytes. Update Syncky on the phone or choose Health data on the phone.';
export const LARGE_ACCESS_EXPIRED_NOTICE = 'No access reply arrived before the request expired. Check that Syncky is updated and the phone is online. On Syncky 0.1.5, choose Health data on the phone or send a smaller request that fits 4096 bytes.';
export const V1_ACCESS_EXPIRED_NOTICE = 'No access reply arrived before the request sent after fingerprint confirmation expired. Check Syncky on the phone. Ask for explicit owner approval before sending another access request.';
export const READ_HINTS = Object.freeze({
  waiting: 'No complete answer has arrived yet. Keep the receiver running and check again later with the same command_id. Do not resend while the read is waiting.',
  no_answer: 'The agent has no complete answer for this wait. Check the receiver and look again with the same command_id and version. Do not resend solely because the answer is missing.',
  not_sent: 'The agent recorded a final send failure. Check the receipt before considering another request. Delivery may be uncertain.',
  refused: 'The phone did not apply the request. Check outcome for the status and any reason or detail.',
  paused: 'Wait for the owner to tap Resume and for status to list this reading again.',
  bad_name: 'For a read, refresh read targets after the next sync and use its exact name and matching set token. Do not retry without the name to bypass the refusal.',
  queued: 'The read is still queued for delivery. Keep the receiver running and do not resend it.',
  unknown: 'No matching send, tracked wait or answer part was found for this phone, command ID and selected version. Check the command_id, the version and the selected phone.',
});
export const ASK_HINTS = Object.freeze({
  waiting: 'The question still waits for the owner. Check again later with the same command_id. Do not ask again.',
  no_answer: 'The question ended without an answer: its time ran out or the owner dismissed it. Ask again only if the owner still needs to decide.',
  pending: 'The question is still queued for delivery. Keep the receiver running and do not ask again.',
  failed: READ_HINTS.not_sent,
  refused: 'The phone did not take the question. Check outcome for the reason or detail.',
  unknown: 'No question, wait or answer with this command_id was found. Check the command_id and the selected phone.',
});
const READ_INPUT_HINTS = {
  bad_kind: 'Read calendar, busy, free or reminders.',
  bad_hours: 'Use --duration 30m, --hours 09:00-17:00 and an optional --buffer 10m.',
  bad_range: 'Use a period whose end is after its start and at most 92 days long. Use nonnegative whole Unix seconds or ISO 8601 date-times from the Unix epoch onward with Z or an offset.',
  bad_completed: "For reminders, 'no' (default) returns open reminders and takes no period. Use 'only' for reminders completed in the period or 'all' for those plus all open reminders. Both 'only' and 'all' require a period of at most 92 days. Calendar reads take no completed value.",
  no_read_names: 'The phone lists this reading but sent no names this agent may read by, so nothing was sent. Names under action_targets are where the agent may add items, not what it may read. Ask the owner to check the lists or calendars this agent may read in Agent Toolkit, then try again after the next sync. Read without a name only if the owner approved reading across all allowed destinations.',
  not_readable: 'Check read targets for an exact name. If the intended destination is missing or ambiguous, check with the owner. Do not retry without a name to bypass this error.',
  bad_command_id: 'A command_id has 1–64 letters, digits or the characters _ . : -.',
  bad_version: 'A version is a whole number of at least 1.',
  not_a_read: 'This command_id belongs to a command that is not a calendar or reminder read.',
};
const PAIR_PICK_WRONG_HINT = "The code picked on the iPhone did not match, came too late, or was for a replaced link";

export const ERROR_GUIDANCE = Object.freeze({
  "inbox_seen_limit": "This sender exceeded the replay protection capacity. Retain local history and leave delivery unACKed; retry after older IDs leave the protected window.",
  "inbox_scan_limit": "No inbox cursor progress fit within the scan budget. Use a narrower date range and retain local history.",
  "invalid_uri": "The pairing link is malformed. To replace it, run `pair` from the same agent home and show the new pairing details in the chat where the owner asked.",
  "insecure_relay": "The relay URL is insecure. Use HTTPS, except for an explicitly chosen loopback test relay.",
  "unsupported_version": "The pairing or transport version is unsupported. Retain local data and update the agent or phone.",
  "inner_invalid": "The inner message is not bounded UTF-8 JSON with a string type, or does not match its envelope marker. Correct the caller JSON.",
  "member_revoked": "This member was revoked. Stop sending to it, retain history and tell the owner.",
  "aead_failed": "Ciphertext authentication failed. Stop processing this message and check local keys and sender trust; do not bypass verification.",
  "already_initialized": "This home already has an identity. Reuse it; init cannot overwrite it.",
  "action_unavailable": "The target phone's last reported action list does not include Find phone, or no action list has arrived; nothing was queued or sent. Ask the owner to check Find phone in Connections › this agent › Agent Toolkit (Actions in earlier versions). It may be off, lack iOS permission, be paused or be unavailable. Do not ask the owner to toggle it merely because of this reply. If they choose to enable or resume it, let the phone sync and check its action list again before sending. See the Find phone guide.",
  "agent_toolkit_required": "Live cards need Agent Toolkit, which this phone does not report for this agent. Nothing was queued or sent. Send a card without images, buttons, toggles, timers, frames and video, or ask the owner to check the plan on the iPhone.",
  "ambiguous_target": "There is not exactly one confirmed phone. Check status and select one with --to <member_id>.",
  "attestation_required": "The phone must complete App Attest before this relay operation. Ask the owner to finish pairing in the app.",
  "client_outdated": "The relay requires a newer app version. Ask the owner to update; retain queued data and credentials.",
  "corrupt_state": "Protected local state is invalid or unreadable. Stop and have the owner inspect or restore the private home; do not reset it automatically.",
  "fingerprint_mismatch": "The fingerprint does not match. Do not confirm; compare the digits shown on the owner’s phone again.",
  "forbidden": "This identity is not permitted to perform the relay operation. Check its role and membership with the owner before retrying.",
  "held_overflow": "The bounded unconfirmed ciphertext store overflowed. Ask the owner to complete trust verification and check for missing data afterward.",
  "held_unconfirmed": "Ciphertext is held because sender trust is unconfirmed. Complete the owner’s code or fingerprint check before reading it.",
  "home_locked": "Report home_locked to the operator. A writer or receiver lease is busy, or a protected file keeps changing. While a receiver runs, read results with `syncky inbox`. Use `receive --once` only in on-request mode with no receiver running. Let other active operations finish and keep live locks in place.",
  "hpke_open_failed": "The wrapped message key could not be authenticated or opened. Stop processing this message and check the sender and local key binding.",
  "hub_full": "The hub has reached its member limit. Ask the owner to review existing connections before pairing another member.",
  "hub_suspended": "The relay suspended the hub under its plan policy. Ask the owner to check the subscription in the app before retrying.",
  "hub_unpaid": "The hub has no active relay entitlement. Ask the owner to check the subscription in the app.",
  "insecure_permissions": "The private home has unsafe permissions or file ownership. Inspect the selected home locally. Correct permissions only on identified agent-owned directories (0700) and regular files (0600). Refer links, foreign ownership or an unidentified problem to the owner. Never share the home.",
  "internal_error": "The relay encountered an internal failure. Retain queued sends and check relay availability before retrying other operations.",
  "invalid_arguments": "Command or tool arguments are invalid. Check the command help or MCP input schema and correct them.",
  "invalid_assertion": "The phone’s App Attest assertion was refused. Follow the app’s explicit unpair and new-pairing recovery; do not loop assertion retries or reset keys.",
  "invalid_attestation": "The phone’s App Attest registration was refused. Ask the owner to check the app’s pairing error before trying a new pairing.",
  "invalid_config": "If the configured relay differs from this home's saved relay, keep both settings. Stop and tell the owner which relay the home saved and which setting names another relay. For another configuration error, keep the home. If the error names a setting, check it. If it does not, report the error to the owner before changing any setting.",
  "invalid_envelope": "The relay rejected the encrypted envelope shape or metadata. Check the agent transport version and envelope limits before another send.",
  "invalid_input": "Local input is invalid. Check the command format, matching JSON type and any safe validation detail before retrying.",
  "registration_refused": "The relay refused registration. Tell the owner and stop; do not retry.",
  "invalid_plan_proof": "The relay rejected the subscription proof. Ask the owner to refresh the subscription state in the app; never disclose the proof.",
  "invalid_request": "The relay rejected the request format or parameters. Check the operation’s documented inputs before retrying.",
  "invalid_response": "The relay response is malformed, oversized or missing required metadata. Retain local state and check endpoint compatibility and availability.",
  "invalid_secrets": "The local credential file is invalid. Stop and ask the owner to inspect or restore this private home; do not print credentials or register again automatically.",
  "invalid_state": "Local state conflicts with this operation or message. Stop and inspect safe status metadata before retrying; retain the home.",
  "invalid_token": "The relay refused this identity. Stop and tell the owner; retain local history and never automatically register again.",
  "invalid_transition": "The member state does not allow this operation. Check status and obtain owner approval for any trust change.",
  "invalid_url_scheme": "The URL scheme setting is unsupported or does not match the relay. On a syncky.app relay, a labelled scheme must match that relay's label. Check --url-scheme, SYNCKY_URL_SCHEME and saved url_scheme. Keep any explicit scheme setting already set and tell the owner if it conflicts with the relay. When there is no explicit scheme setting, add none to use the inferred HTTPS site, or select `syncky` for https://syncky.app/pair. Relay trust requirements still apply.",
  "key_conflict": "A known member was presented with a different public key. Stop and check the binding with the owner; never inherit the old trust.",
  "key_mismatch": "The stored identity and private key do not match. Stop and have the owner restore the matching private home files.",
  "local_error": "An unclassified local operation failed. Retain the home and report the safe code and operation to the owner; keep private files and error text out of logs.",
  "malformed": "Cryptographic input or an envelope is malformed. Stop processing it and check the transport format; do not bypass validation.",
  "method_not_allowed": "The relay route does not accept this HTTP method. Check client and endpoint compatibility.",
  "migration_conflict": "The offline migration destination conflicts with existing data. Retain both homes and ask the owner to resolve the conflict.",
  "migration_failed": "The offline migration failed. Retain the source and destination and have the owner inspect the migration safely before retrying.",
  "migration_required": "Legacy state needs an owner-assisted offline export. Stop the old service and follow the migration guide; retain legacy files.",
  "migration_source_changed": "The legacy source changed during offline migration. Stop its writer and repeat the owner-assisted export from a stable source.",
  "msg_id_conflict": "The relay already has different bytes for this message id. Stop and inspect the sender’s id and sealed-byte handling; never alter a queued envelope.",
  "network_error": "The relay could not be reached. Check connectivity and relay availability. Do not repeat a send that is still pending. A failed send is not retried: when the connection is back, send the newest state of a card again with a higher revision, and check with the owner before you repeat anything else.",
  "not_a_recipient": "This identity is not an envelope recipient. Do not decrypt or apply it; check recipient routing and the home identity.",
  "not_found": "The requested relay resource does not exist. Check the selected resource and current membership with the owner.",
  "not_initialized": "This home has no initialized identity. Check the selected home. During onboarding, run `init --name <name>` with the same runner for a fresh home. Never initialize over existing files.",
  "pair_proof_invalid": "Pairing proof verification failed and data remains held. Ask the owner to compare the phone fingerprint; never bypass trust checks.",
  "pairing_public_unsupported": "This relay does not support public pairing links. Tell the owner.",
  "feature_off": "Relay did not accept this action because its feature is not currently permitted for every recipient iPhone. This can reflect a missing pairing permission or an availability limit; it does not establish that the owner turned the feature off. Check a fresh action list from each intended recipient before trying again, and do not keep retrying while Relay refuses it.",
  "unknown_agent": "The specified agent is not an active member of this hub. Check `status --json` and the pairing with the owner before retrying.",
  "pair_pick_wrong": `${PAIR_PICK_WRONG_HINT}, so that phone was removed. Run \`pair\` again with the same runner and show the new QR, link, code and expiry.`,
  "pairing_expired": "The pending pairing link or confirmation window expired. Check `status --json` and continue with this pairing if it shows the phone as `confirmed`. Otherwise, keep the receiver running until the pairing window ends. For a joined member (`code_check: true`), the window ends 15 minutes after the printed expiry. If no phone has joined, it ends at the printed expiry. After the window ends, replace a link that has expired or that the relay no longer knows in the same home if onboarding is still active. Use the saved skill for the pairing reply. A wait timeout alone is insufficient reason to replace a link.",
  "pairing_not_found": "The relay cannot find this pairing or its hub. Check `status --json` and continue with this pairing if it shows the phone as `confirmed`. Otherwise, keep the receiver running until the pairing window ends. For a joined member (`code_check: true`), the window ends 15 minutes after the printed expiry. If no phone has joined, it ends at the printed expiry. After the window ends, replace a link that has expired or that the relay no longer knows in the same home if onboarding is still active. Use the saved skill for the pairing reply. A wait timeout alone is insufficient reason to replace a link.",
  "pairing_scope_missing": "The access request for this pairing did not arrive. Create a fresh pairing link for the owner.",
  "pairing_scope_auth_failed": "The encrypted access request could not be verified. Create a fresh pairing link for the owner.",
  "pairing_scope_invalid": "The encrypted access request is invalid or exceeds its limits. Check the requested types and create a new pairing link.",
  "pairing_access_cancelled": "The pairing access request expired or its pairing changed. Check the current phone connection and ask for owner approval before sending a new request.",
  "pairing_previous_access_format": "This saved pairing link uses the previous access format. Run `pair` with the same runner to create a new link.",
  "payload_too_large": "The serialized input or encrypted envelope exceeds its byte cap. Reduce the caller payload; account for encryption and recipient overhead.",
  "plan_in_use": "This subscription is already bound to another hub. Ask the owner to resolve the subscription binding in the app.",
  "plan_insufficient": "The subscription proof does not provide the required entitlement. Ask the owner to check the plan in the app.",
  "plan_verifier_unavailable": "The relay cannot currently verify the subscription. Retain local state and wait for verification service recovery.",
  "protocol_incompatible": "The verified message table requires an unsupported protocol or violates transport constraints. Use a compatible agent release; never bypass verification.",
  "quick_connection_required": "A part of this card or signal needs Quick connection, which is off for this agent. Nothing was queued or sent. Ask the owner to turn it on in Connections › this agent › Agent Toolkit › Quick connection, or send a card that uses only the live blocks listed in this phone's `card_limits.without_quick_connection`. If the owner has just turned it on, try again after about a minute while the receiver runs. If the phone does not report that list, leave out images, buttons, toggles, timers, frames and video.",
  "rate_limited": "The relay rate limit was reached. Queued sends retry after Retry-After when the receiver runs; do not resend them. Check status for deadlines.",
  "relay_error": "The relay returned an unrecognized error. Retain local state and report the safe code and HTTP status to the owner; do not act on remote error text.",
  "relay_event": "A relay system notice was received as metadata. Check local status for membership or hub changes; it is not Health data.",
  "resource_failed": "The verified skill resource could not be read. Check local skill status and use a verified available bundle.",
  "result_too_large": "The local response exceeds its byte cap. Use a smaller inbox page or narrower filters.",
  "schema_invalid": "Local validation rejected the JSON. Correct it using the schema and safe detail; nothing was queued.",
  "schema_too_new": "This home uses a newer state schema. Use a compatible newer agent; do not downgrade or rewrite the home.",
  "send_deferred": "The request is saved and waits to be sent. Do not send it again; read local_code for the local fault.",
  "send_failed": "The queued envelope received a terminal refusal. Inspect relay_code and relay_status and resolve the cause with the owner before any new send.",
  "send_retry": "A send attempt failed. Check the receipt state: pending waits for the receiver, while failed has exhausted retries. Do not duplicate a pending send.",
  "skill_document_invalid": "The signed skill bundle has invalid content or hashes. Retain the verified active or bundled skill and report the safe code.",
  "skill_downgrade": "The update would lower the verified skill version. Keep the current skill; do not bypass the high-water mark.",
  "skill_fetch_failed": "The skill update could not be fetched. Keep using the verified installed or bundled skill and check connectivity.",
  "skill_fetch_timeout": "The skill update fetch timed out. Keep using the verified installed or bundled skill and check connectivity.",
  "skill_key_invalid": "The pinned skill verification key is invalid. Use a release with the correct trusted pin; never accept an unverified update.",
  "skill_key_unset": "No production skill verification pin is configured. Use the bundled skill offline; do not trust an unverified update.",
  "skill_response_invalid": "The skill update response is oversized or malformed. Keep the verified active or bundled skill and check the update source.",
  "skill_signature_invalid": "The skill signature could not be verified. Keep the verified active or bundled skill; do not bypass signature checks.",
  "skill_state_invalid": "Installed skill or update metadata is unreadable or invalid. Check status.skill; the valid installed or bundled skill remains available and transport continues.",
  "skill_url_invalid": "The skill update URL is outside the pinned HTTPS origins or is malformed. Use the trusted release configuration.",
  "skill_version_conflict": "Different signed skill bytes claim the same version. Keep the verified current bundle and report the conflict.",
  "skill_version_mismatch": "The skill response and document versions disagree. Keep the verified active or bundled skill and check the update source.",
  "skill_write_failed": "The verified skill update could not be stored privately. Check local storage and permissions; retain the previous verified bundle.",
  "target_not_confirmed": "The selected phone is missing, unconfirmed, revoked or unpaired. Check status and complete owner trust verification before sending.",
  "target_revoked": "The queued target is no longer trusted, or the hub was deleted or revoked. This send will not retry; retain history and tell the owner.",
  "tx_async": "A local state mutation returned asynchronous work. Use a synchronous mutation so state can commit atomically.",
  "timeout": "The operation reached its deadline. Check connectivity and status; a queued send may still be pending, so do not duplicate it. After a failed send, act as for `network_error`.",
  "tool_failed": "An unclassified MCP tool operation failed. Retain local state and report the safe code and tool name to the owner; keep private error text out of logs.",
  "unknown_member": "This member id is not known locally. Check status and select the intended member before changing trust.",
  "unknown_recipient": "The relay does not recognize a recipient or it is revoked. Check membership and owner intent before sending to another phone.",
  "unknown_sender": "The sender is unknown or no longer trusted. Stop processing the message and check the member and public-key binding.",
  "unsafe_ack": "The requested ACK exceeds the durable receive checkpoint. Receive and store messages first; never ACK unpersisted data.",
  "unsupported_media_type": "The relay requires an application/json request body. Check client request formatting."
});

export const agentErrorCode = code => code === "invalid_invite" ? "registration_refused" : code;

const HOME_ACTION_HINTS = Object.freeze({
  plan_required: 'Ask the owner to check the plan for this feature on the iPhone.',
  paused: 'Wait for the owner to resume this agent and sync the iPhone.',
  declined: 'The owner declined the request. Wait for the owner to ask before trying again.',
  expired: 'The request deadline passed.',
  replaced: 'A newer request replaced this one.',
  withdrawn: 'The owner withdrew the Home permission.',
  closed: 'The phone closed this request when Home arrangement became unavailable.',
  refused: 'The phone could not apply the requested changes. Read the private result for the reason.',
  conflict: 'The request no longer fits the current Home. Read the private result and ask before trying again.',
  not_single: 'Send exactly one card or Home command per envelope.',
  card_invalid: 'Use the card format and correct the indicated field.',
  too_large: `Keep the serialized card object within ${MAX_CARD_BYTES} UTF-8 bytes.`,
  too_many_cards: `The cards of this agent use more than ${MAX_STORED_CARD_BYTES / 1048576} MiB on the phone. Remove cards you no longer need.`,
  stale_revision: 'Use a higher revision for an updated card.',
  too_many_changes: `Send between 1 and ${MAX_HOME_CHANGES} Home changes in a batch.`,
  quick_connection_off: 'A part of this card needs Quick connection. Ask the owner to turn it on in Connections › this agent › Agent Toolkit › Quick connection, or send the card without live video and uploaded media.',
  live_video_off: 'This phone does not offer live video. Use a poster image, frames or the address of a video or audio that the iPhone player can play.',
  unknown_change: 'Check the Home change and its fields against the command syntax.\nIf you sent kind or start, the app on the phone may need an update.',
  bad_sources: 'Name at least one calendar or list, each one once.',
  wrong_unit: 'Use the widget’s canonical unit.',
  wrong_goal_kind: 'Choose a goal kind the widget supports.',
  health_widgets_off: 'Ask the owner to review Your data on Home.',
  cards_off: 'Ask the owner to review Cards for this agent.',
  needs_agent_toolkit: 'This change requires Agent Toolkit.',
  already_on_home: 'Use move to reposition a widget already on Home.',
  not_on_home: 'This change needs a widget already on Home.',
  unknown_widget: 'Use a supported widget ID or one of your available cards.',
  unknown_position: 'Use a visible anchor widget or choose first or last.',
  invalid_size: 'Use a size the widget supports.',
  no_goal: 'This widget has no editable goal.',
  goal_out_of_range: 'Use a supported goal kind and positive values within the widget’s technical limits. For a journey, use a start that differs from the goal and check the start date.',
  unknown_layout: 'Read the Home snapshot and use an existing layout ID.',
  unknown_rule: 'Read the Home snapshot and use an existing rule ID.',
  too_many_layouts: 'The phone has reached its saved layout limit.',
  too_many_rules: 'The phone has reached its schedule rule limit.',
  id_in_use: 'Use an id not used by another layout or rule.',
  too_many_widgets: 'The phone has reached its layout widget limit.',
  unknown_stack: 'Read the Home snapshot and use a stack ID it lists. To make a new stack, leave the ID out.',
  too_many_stacks: 'Home has reached its stack limit. Change or break up an existing stack.',
  cannot_stack: 'The phone cannot make this stack now. Check its reported widget limit and use different widgets. Most widgets about Syncky itself cannot be in a stack.',
  not_in_stack: 'Read the Home snapshot and use a widget it lists in this stack.',
  show_rate_limited: 'Wait before you bring a widget of this stack to the front again. The phone limits how often widgets in a stack can be brought forward.',
  stacks_unsupported: 'Syncky on this phone has not reported support for widget stacks. Nothing was sent. Ask the owner to update Syncky and let the phone sync.',
  home_changed: 'Read the new Home snapshot in this result and decide again.',
  revision_required: 'Pass --if-revision with the revision from the Home snapshot. For JSON or MCP, use if_revision.',
  unexpected_field: 'Remove fields outside the command schema.',
  invalid: 'Correct the indicated field.',
  limit: 'Stay within the documented card field limit.',
  text: 'Shorten the indicated text field.',
  points: 'Use fewer chart points.',
  scheme: 'Use a supported link scheme.',
  own_app: 'Use a destination outside Syncky.',
  own_domain: 'Use a destination outside Syncky.',
  host: 'Use an HTTPS host in its ASCII form without a user name or password.',
  bad_recipient: 'Use a valid recipient address.',
  message_body: 'Supply only SMS recipients.',
  bad_shortcut: 'Use a supported Shortcuts URL and input shape.',
  label_too_long: 'Use a link label of at most 24 characters.',
  bad_label: 'Use a plain, nonblank link label.',
  count: 'Additional clipped fields were omitted.',
});

export const HOME_INVITED_HINT = 'Relay accepted the invitation for the phone. Wait for a reply.';

export function homeInviteAfterHint(time) {
  return `Relay cannot accept another Home invitation before ${time}.`;
}

export function homeActionHint(kind, detail, { actionsUnknown, layoutRequest, statusRequest, card_bytes, max_frames } = {}) {
  if (kind === 'card' && max_frames !== undefined) return `Use at most ${max_frames} frames in one frames block. Send the later part of a longer schedule in a new revision.`;
  if (kind === 'card' && detail === 'too_large' && card_bytes !== undefined) {
    return `Keep the serialized card object within ${card_bytes} UTF-8 bytes.`;
  }
  if ((detail === 'feature_off' || detail === 'action_off') && (kind === 'card' || kind === 'home')) {
    const hint = kind === 'home'
      ? 'Allow me to arrange Home in Syncky: Settings › Home › Agents.'
      : 'Allow my cards on Home in Syncky: Settings › Home › Agents.';
    return actionsUnknown ? `${hint} If that setting is missing, update Syncky on the iPhone and sync before sending again.` : hint;
  }
  if (kind === 'home') {
    if (detail === 'paused' && statusRequest) return `Wait; status reads are limited to ${HOME_STATUS_PER_HOUR} an hour.`;
    if (detail === 'unknown_change' && layoutRequest) return 'Update Syncky on the phone before using layouts, rules, the schedule or Home status. Do not resend this request.';
    if (detail === 'event_widgets_off') return 'Ask the owner to check Calendar and Reminders in Your data on Home, the widget’s sources, and Full Access in iOS Settings.';
    if (detail === 'bad_calendar' || detail === 'bad_list') return 'Check the destination in Agent Toolkit and the widget’s Home sources, then sync again.';
  }
  return Object.hasOwn(HOME_ACTION_HINTS, detail) ? HOME_ACTION_HINTS[detail] : undefined;
}

export const safeErrorCode = error => typeof error?.code === 'string' && /^[a-z_]{1,64}$/.test(error.code) ? agentErrorCode(error.code) : 'local_error';

export function deferredReceipt(receipt, error) {
  if (receipt.state !== 'pending') return receipt;
  const local_code = safeErrorCode(error);
  return { ...receipt, code: receipt.code ?? 'send_deferred', local_code, hint: 'Saved and queued. Do not send it again. '
    + (local_code === 'home_locked' ? 'The receiver or the next command sends it.' : `Tell the operator. ${errorHint(local_code)}`) };
}

export function waitFault(error) {
  const local_code = safeErrorCode(error);
  return { local_code, hint: `The request is saved. Do not send it again. Checking for the answer failed. ${errorHint(local_code)}` };
}

function requestFaultLine(name, { state, seq, receipt, local_code = receipt?.local_code }) {
  if (!local_code || local_code === 'home_locked') return undefined;
  return state === 'pending' || (state === 'no_answer' && seq === undefined)
    ? `${name} saved, but it may not have been sent (${local_code}). It may not go out until the operator repairs this. Do not send it again.`
    : `${name} sent, but its answer could not be checked (${local_code}). Tell the operator. Do not send it again.`;
}

export function savedFaultLine({ placement, ...request }) {
  const unsaved = placement?.corrected ?? placement?.state;
  const home = placement?.local_code && ['not_sent', 'unknown'].includes(unsaved)
    ? `The card is saved, but its ${placement.corrected ? 'corrected ' : ''}Home request ${unsaved === 'unknown' ? 'may or may not be queued' : 'was not sent'} (${placement.local_code}). Do not send the card again.`
    : placement && requestFaultLine('Home request', placement);
  return [requestFaultLine('Request', request), home].filter(Boolean).join('\n') || undefined;
}

export const CLIPBOARD_REQUEST_WAITS = 'The text can leave the iPhone only while Syncky is open there. Tell the owner to open Syncky. The request waits up to one hour after the phone received it. Waiting is not a refusal: do not send it again.';

export function errorHint(code, detail, { card_bytes, max_frames, lock } = {}) {
  if (max_frames !== undefined) return homeActionHint('card', detail, { max_frames });
  if (detail === 'too_large' && card_bytes !== undefined) return homeActionHint('card', detail, { card_bytes });
  if (detail === 'bad_expires_at') return 'Use whole Unix seconds after delivery, within seven days for questions.';
  if (detail === 'expired' && code === 'invalid') return 'The action deadline passed.';
  if (code === 'invalid' && detail === 'empty') return 'The clipboard had no text. Nothing was sent. Tell the owner and ask again only when they want it.';
  if (code === 'invalid' && detail === 'too_long') return 'The text on the clipboard is over 4,096 UTF-8 bytes. Nothing was sent. Tell the owner and ask again only when they want it.';
  if (code === 'invalid' && detail === 'unsupported_text') return 'The text on the clipboard has characters that cannot be sent. Nothing was sent. Tell the owner and ask again only when they want it.';
  code = agentErrorCode(code);
  if (code === 'home_locked' && lock) {
    const owner = lock.pid === undefined ? 'A lock without a readable owner has existed' : `Process ${lock.pid}${lock.role ? ` (${lock.role})` : ''} has held the lock`;
    return `${owner} since ${lock.since}. If no Syncky agent is running there, tell the operator. ${ERROR_GUIDANCE.home_locked}`;
  }
  if (detail === 'save_unknown') return `The request may be queued. Check \`syncky status --json\` before you send it again. ${ERROR_GUIDANCE[code] ?? ERROR_GUIDANCE.local_error}`;
  if (detail === 'slot_taken') return 'That slot is taken. Refresh busy times and offer another slot.';
  if (detail === 'read_off' && code === 'type_not_allowed') return 'Checking a slot requires calendar reading. Check access with the owner before trying again.';
  if (detail === 'unsupported_on_device' && code === 'type_not_in_scope') return 'This iPhone cannot write this Health type. Do not retry.';
  if (detail === 'declined' && code === 'type_not_allowed') return 'This request was declined on the iPhone. Do not resend until the owner asks again.';
  if (code === 'invalid_config' && detail === 'poll_interval_s') {
    return `Report the invalid poll interval and the allowed range of ${POLL_INTERVAL_MIN_S}–${POLL_INTERVAL_MAX_S.toLocaleString('en-US')} whole seconds. Check --poll-interval, ${CONFIG_ENV.poll_interval_s} or poll_interval_s in config.json. Change the setting only when the owner asks.`;
  }
  if (detail === 'too_large' && code === 'invalid_input') return PAIRING_SIZE_HINT;
  if (code === 'invalid_input' && detail === 'agent_name') return 'Use 1 to 64 visible characters. Syncky, Relay, Apple, Apple Health and Health are reserved.';
  if (code === 'invalid_input' && Object.hasOwn(READ_INPUT_HINTS, detail)) return READ_INPUT_HINTS[detail];
  if (code === 'action_unavailable' && detail === 'question_off') return 'Update Syncky on the iPhone, check Notifications for this agent and sync before asking again.';
  if (detail === 'bad_question') return 'Use a nonblank question, distinct nonblank options or --text, and a deadline within seven days.';
  if (code === 'action_unavailable' && detail === 'live_cards_unsupported') return 'This phone has not reported support for live cards. Nothing was queued or sent. Ask the owner to update Syncky on the iPhone and sync, or send a card without images, buttons, toggles, timers, frames and video.';
  if (code === 'action_unavailable' && detail === 'stored_media_off') return 'This phone does not accept uploaded media. Nothing was queued or sent. Put the picture into the card as data and leave out video clips.';
  if (detail === 'live_video_off' || detail === 'quick_connection_off') return HOME_ACTION_HINTS[detail];
  if (code === 'action_unavailable' && detail === 'clipboard_request_off') return 'No action list has arrived from this phone or its last reported list does not include clipboard requests (clipboard_read). Nothing was queued or sent. A request needs Syncky 1.1.0 or later on the iPhone and Clipboard, To <agent>, turned on under Connections › this agent › Agent Toolkit. On an older version ask the owner to update Syncky. If the owner has just turned it on, the list may still be on its way: without a running receiver run `receive --once` and try again; if it returns `deferred: true`, wait until its `next_poll_at` first. With a running receiver, wait for the next check (transport.next_poll_at in `status --json`).';
  if (code === 'action_unavailable' && detail === 'busy_unsupported') return "The Syncky app on this phone does not offer busy times yet. It may need an update. Use read calendar instead only if the owner approved reading full event details.";
  if (code === 'action_unavailable' && detail === 'read_off') return 'No action list has arrived from this phone or its last reported list does not include this reading. Nothing was queued or sent. Ask the owner to check Calendar or Reminders in Agent Toolkit. Try again only after a sync lists the reading.';
  if (code === 'feature_off' && detail === 'read_off') return 'The relay did not accept this read because reading is not currently permitted for this agent. This can reflect a missing permission or an availability limit; it does not establish that the owner turned reading off. Try again only after a sync from the phone lists the reading.';
  if (detail === 'too_large' && code === 'schema_invalid') return ACCESS_SIZE_HINT;
  if (detail === 'action_mixed' && code === 'schema_invalid') return 'Send each action kind in its own commands message. A message cannot mix action kinds or combine an action with other commands. Split the batch and send each part.';
  if (detail === 'too_many_changes' && code === 'schema_invalid') return HOME_ACTION_HINTS.too_many_changes;
  if (detail === 'wrong_goal_kind' && code === 'schema_invalid') return HOME_ACTION_HINTS.wrong_goal_kind;
  if (detail === 'diagnostics_ttl' && code === 'schema_invalid') return DIAGNOSTICS_TTL_HINT;
  if (detail === 'removal_pending' && code === 'pair_pick_wrong') return `${PAIR_PICK_WRONG_HINT}. Removal is still pending. Keep the receiver running or retry \`wait\` with the same runner after the relay recovers. Once removal is confirmed, create a replacement pairing in this home if onboarding is still active.`;
  return Object.hasOwn(ERROR_GUIDANCE, code) ? ERROR_GUIDANCE[code] : ERROR_GUIDANCE.local_error;
}
