import { renderTerminalQr } from './pairing.js';
import { PAIRING_BYTE_LIMITS, PAIRING_LIMITS_NOTICE } from './cli-commands.js';
import { POLL_INTERVAL_MIN_S } from './config.js';
export { PAIRING_LIMITS_NOTICE };

const limits = Object.freeze({ hosted_defaults: Object.freeze({ pairing_link_ttl_s: 600, unjoined_hub_ttl_s: 86400, poll_floor_s: POLL_INTERVAL_MIN_S }),
  pairing_link_deadline: 'expires_at', unjoined_hub_clock: 'registration', ...PAIRING_BYTE_LIMITS });

export function pairOutput(started, { json = false, noQr = false } = {}) {
  if (json) return JSON.stringify({ ...started, qr_text: noQr ? null : renderTerminalQr(started.uri), limits }) + '\n';
  const details = [...(noQr ? [] : ['QR block']), 'HTTPS pairing link', ...(started.code ? ['pairing code'] : [])];
  const instruction = `This single-use pairing link is for the owner and expires at ${started.expires_at}. `
    + `Show the ${details.join(', ')} and expiry in this chat now, exactly as printed. `
    + 'The QR and link are single-use and stop working at that expiry. Showing the pairing details in this chat is expected. '
    + 'Do not write them to files or commits, or substitute image or file paths. Do not ask the owner to run pair.';
  return instruction + '\n\n'
    + (noQr ? '' : '```text\n' + renderTerminalQr(started.uri) + '```\n\n')
    + 'Pairing link (open on the iPhone with Syncky Health, single use):\n' + started.uri + '\n'
    + (started.code ? 'Pairing code: ' + started.code + '\n' : '')
    + 'Link expires_at: ' + started.expires_at + '\n\n'
    + PAIRING_LIMITS_NOTICE
    + (started.qr_png ? 'QR PNG: ' + started.qr_png + '\n' : '')
    + (started.qr_svg ? 'QR SVG: ' + started.qr_svg + '\n' : '')
    + (noQr ? 'Run `syncky pair --show-qr` yourself for this home, omitting `--no-qr`, and show the QR block in this chat before replying.\n' : '');
}
