import { createHash } from 'node:crypto';

// The phone derives the same four digits from the opened request; they tell the owner which request a notification is, nothing more.
export function confirmNumber({ hubId, from, commandId, version }) {
  const digest = createHash('sha256').update(`syncky-confirm-v1|${hubId}|${from}|${commandId}|${version}`).digest();
  return String(digest.readUInt32BE(0) % 10000).padStart(4, '0');
}

export const CONFIRM_NUMBERS_NOTICE = 'Tell the owner these confirmation numbers now, in a visible message before any other step, then wait for the final result without resending.';

export function commandConfirmNumbers(commands, identity) {
  if (!identity?.hub_id || !identity.member_id || !Array.isArray(commands)) return [];
  return commands.filter(c => typeof c?.command_id === 'string' && Number.isSafeInteger(c.version) && c.version > 0)
    .map(({ command_id, version }) => ({ command_id, version,
      confirm_number: confirmNumber({ hubId: identity.hub_id, from: identity.member_id, commandId: command_id, version }) }));
}

// The phone's inner JSON stays as received; the numbers ride beside it on the local record.
export function withConfirmNumbers(record, identity) {
  if (record?.type !== 'sync' || record.inner?.type !== 'sync' || !Array.isArray(record.inner.acks)) return record;
  const numbers = commandConfirmNumbers(record.inner.acks.filter(a => a?.status === 'awaiting_user'), identity);
  return numbers.length ? { ...record, confirm_numbers: numbers, notice: CONFIRM_NUMBERS_NOTICE } : record;
}
