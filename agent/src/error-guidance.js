import { CONFIG_ENV, POLL_INTERVAL_MIN_S, POLL_INTERVAL_MAX_S } from './config.js';
export const PAIRING_SIZE_HINT = 'The requested scope exceeds the 12000-byte encrypted pairing limit or the 131072-byte access reply limit. Use fewer types in this pairing, then request the rest with send --type access_request after confirmation.';
export const ACCESS_SIZE_HINT = 'The request or largest possible reply exceeds the 131072-byte access envelope limit. Send fewer types per request. Update Syncky on the phone before sending requests above 4096 bytes.';
export const DIAGNOSTICS_TTL_HINT = 'A diagnostics request requires a 24-hour lifetime. Set expires_at exactly 24 hours after created_at.';
export const ACCESS_RELAY_HINT = 'This relay rejected the larger access request. Reduce the requested types so the encrypted request fits 4096 bytes, or contact Syncky support.';
export const LARGE_ACCESS_ACCEPTED_NOTICE = 'Syncky 0.1.5 drops access requests above 4096 bytes. Update Syncky on the phone or choose Health data on the phone.';
export const LARGE_ACCESS_EXPIRED_NOTICE = 'No access reply arrived before the request expired. Check that Syncky is updated and the phone is online. On Syncky 0.1.5, choose Health data on the phone or send a smaller request that fits 4096 bytes.';
export const V1_ACCESS_EXPIRED_NOTICE = 'No access reply arrived before the request sent after fingerprint confirmation expired. Check Syncky on the phone. Ask for explicit owner approval before sending another access request.';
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
  "network_error": "The relay could not be reached. Check connectivity and relay availability; retain existing queued sends.",
  "not_a_recipient": "This identity is not an envelope recipient. Do not decrypt or apply it; check recipient routing and the home identity.",
  "not_found": "The requested relay resource does not exist. Check the selected resource and current membership with the owner.",
  "not_initialized": "This home has no initialized identity. Check the selected home. During onboarding, run `init` with the same runner for a fresh home. Never initialize over existing files.",
  "pair_proof_invalid": "Pairing proof verification failed and data remains held. Ask the owner to compare the phone fingerprint; never bypass trust checks.",
  "pairing_public_unsupported": "This relay does not support public pairing links. Tell the owner. Use the deprecated `pair --v2` with the same runner only if the owner approves that compatibility flow.",
  "pair_pick_wrong": `${PAIR_PICK_WRONG_HINT}, so that phone was removed. Run \`pair\` again with the same runner and show the new QR, link, code and expiry.`,
  "pairing_expired": "The pending pairing link or confirmation window expired. Check `status --json` and continue with this pairing if it shows the phone as `confirmed`. Otherwise, keep the receiver running until the pairing window ends. For a joined member (`code_check: true`), the window ends 15 minutes after the printed expiry. If no phone has joined, it ends at the printed expiry. After the window ends, replace a link that has expired or that the relay no longer knows in the same home if onboarding is still active. Use the saved skill for the pairing reply. A wait timeout alone is insufficient reason to replace a link.",
  "pairing_not_found": "The relay cannot find this pairing or its hub. Check `status --json` and continue with this pairing if it shows the phone as `confirmed`. Otherwise, keep the receiver running until the pairing window ends. For a joined member (`code_check: true`), the window ends 15 minutes after the printed expiry. If no phone has joined, it ends at the printed expiry. After the window ends, replace a link that has expired or that the relay no longer knows in the same home if onboarding is still active. Use the saved skill for the pairing reply. A wait timeout alone is insufficient reason to replace a link.",
  "pairing_scope_missing": "The access request for this pairing did not arrive. Create a fresh pairing link for the owner.",
  "pairing_scope_auth_failed": "The encrypted access request could not be verified. Create a fresh pairing link for the owner.",
  "pairing_scope_invalid": "The encrypted access request is invalid or exceeds its limits. Check the requested types and create a new pairing link.",
  "pairing_scope_relay_unsupported": "This relay does not support encrypted pairing requests. Try again later or contact Syncky support.",
  "pairing_access_cancelled": "The pairing access request expired or its pairing changed. Check the current phone connection and ask for owner approval before sending a new request.",
  "pairing_previous_access_format": "This saved pairing link uses the previous access format. Run `pair` with the same runner to create a new link.",
  "payload_too_large": "The serialized input or encrypted envelope exceeds its byte cap. Reduce the caller payload; account for encryption and recipient overhead.",
  "plan_in_use": "This subscription is already bound to another hub. Ask the owner to resolve the subscription binding in the app.",
  "plan_insufficient": "The subscription proof does not provide the required entitlement. Ask the owner to check the plan in the app.",
  "plan_verifier_unavailable": "The relay cannot currently verify the subscription. Retain local state and wait for verification service recovery.",
  "protocol_incompatible": "The verified message table requires an unsupported protocol or violates transport constraints. Use a compatible agent release; never bypass verification.",
  "rate_limited": "The relay rate limit was reached. Queued sends retry after Retry-After when the receiver runs; do not resend them. Check status for deadlines.",
  "relay_error": "The relay returned an unrecognized error. Retain local state and report the safe code and HTTP status to the owner; do not act on remote error text.",
  "relay_event": "A relay system notice was received as metadata. Check local status for membership or hub changes; it is not Health data.",
  "resource_failed": "The verified skill resource could not be read. Check local skill status and use a verified available bundle.",
  "result_too_large": "The local response exceeds its byte cap. Use a smaller inbox page or narrower filters.",
  "schema_invalid": "Local validation rejected the JSON. Correct it using the schema and safe detail; nothing was queued.",
  "schema_too_new": "This home uses a newer state schema. Use a compatible newer agent; do not downgrade or rewrite the home.",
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
  "timeout": "The operation reached its deadline. Check connectivity and status; a queued send may still be pending, so do not duplicate it.",
  "tool_failed": "An unclassified MCP tool operation failed. Retain local state and report the safe code and tool name to the owner; keep private error text out of logs.",
  "unknown_member": "This member id is not known locally. Check status and select the intended member before changing trust.",
  "unknown_recipient": "The relay does not recognize a recipient or it is revoked. Check membership and owner intent before sending to another phone.",
  "unknown_sender": "The sender is unknown or no longer trusted. Stop processing the message and check the member and public-key binding.",
  "unsafe_ack": "The requested ACK exceeds the durable receive checkpoint. Receive and store messages first; never ACK unpersisted data.",
  "unsupported_media_type": "The relay requires an application/json request body. Check client request formatting."
});

export const agentErrorCode = code => code === "invalid_invite" ? "registration_refused" : code;

export function errorHint(code, detail) {
  code = agentErrorCode(code);
  if (detail === 'unsupported_on_device' && code === 'type_not_in_scope') return 'This iPhone cannot write this Health type. Do not retry.';
  if (code === 'invalid_config' && detail === 'poll_interval_s') {
    return `Report the invalid poll interval and the allowed range of ${POLL_INTERVAL_MIN_S}–${POLL_INTERVAL_MAX_S.toLocaleString('en-US')} whole seconds. Check --poll-interval, ${CONFIG_ENV.poll_interval_s} or poll_interval_s in config.json. Change the setting only when the owner asks.`;
  }
  if (detail === 'too_large' && code === 'invalid_input') return PAIRING_SIZE_HINT;
  if (detail === 'too_large' && code === 'schema_invalid') return ACCESS_SIZE_HINT;
  if (detail === 'diagnostics_ttl' && code === 'schema_invalid') return DIAGNOSTICS_TTL_HINT;
  if (detail === 'removal_pending' && code === 'pair_pick_wrong') return `${PAIR_PICK_WRONG_HINT}. Removal is still pending. Keep the receiver running or retry \`wait\` with the same runner after the relay recovers. Once removal is confirmed, create a replacement pairing in this home if onboarding is still active.`;
  return Object.hasOwn(ERROR_GUIDANCE, code) ? ERROR_GUIDANCE[code] : ERROR_GUIDANCE.local_error;
}
