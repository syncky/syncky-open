import { renderTerminalQr } from './pairing.js';
import { PAIRING_BYTE_LIMITS, PAIRING_LIMITS_NOTICE } from './cli-commands.js';
import { POLL_INTERVAL_MIN_S } from './config.js';
export { PAIRING_LIMITS_NOTICE };

const limits = Object.freeze({ hosted_defaults: Object.freeze({ pairing_link_ttl_s: 600, unjoined_hub_ttl_s: 86400, poll_floor_s: POLL_INTERVAL_MIN_S }),
  pairing_link_deadline: 'expires_at', unjoined_hub_clock: 'registration', ...PAIRING_BYTE_LIMITS });

export function ownerExpiry(expiresAt) {
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return String(expiresAt);
  const iso = at.toISOString();
  return iso.replace('.000Z', 'Z').replace('T', ' ').replace('Z', ' UTC');
}

export function qrBlockSize(qrText) {
  const lines = qrText.replace(/\n$/, '').split('\n');
  return { lines: lines.length, width: Math.max(...lines.map(line => [...line].length)) };
}

export function pairOutput(started, { json = false, noQr = false, noQrPng = false, media = false, pngRequested = false } = {}) {
  if (json) return JSON.stringify({ ...started, qr_text: noQr ? null : renderTerminalQr(started.uri), limits }) + '\n';
  const publicPairing = started.version === 3;
  const details = [...(noQr ? [] : ['QR block']), 'HTTPS pairing link', ...(started.code ? ['pairing code'] : [])];
  const png = started.qr_png;
  const showPng = png && !/\s/.test(png);
  const showMedia = media && showPng;
  const firstReply = showMedia
    ? 'In the first reply, copy the MEDIA line first, followed by the HTTPS pairing link, pairing code and expiry exactly as printed,'
    : 'In the first reply, copy any MEDIA line first, followed by the QR block, HTTPS pairing link, pairing code and expiry exactly as printed,';
  const publicInfo = started.link_form === 'short'
    ? "a fingerprint that the Syncky app uses to fetch this agent's public pairing details from the relay and to check them."
    : "the relay address, the hub and pairing ids, and this agent's name and public key.";
  const instruction = publicPairing
    ? `This pairing QR and link hold only public pairing information: ${publicInfo} They share no data by themselves. For onboarding, follow the saved skill's receiver startup and one liveness check before replying. ${firstReply} then the phone step and the receiving notice from the saved skill word for word (run \`skill\` with the same runner if you have not saved it). The owner scans the QR in Syncky and picks the code on the iPhone; pairing completes after that pick. Do not write them to files or commits, or replace the QR, link or code with a file path. Do not ask the owner to run pair.`
    : `This single-use pairing link is for the owner and expires at ${started.expires_at}. `
    + `Show the ${details.join(', ')} and expiry in this chat now, exactly as printed. `
    + 'The QR and link are single-use and stop working at that expiry. Showing the pairing details in this chat is expected. '
    + 'Do not write them to files or commits, or substitute image or file paths. Do not ask the owner to run pair.';
  const qrText = noQr ? '' : renderTerminalQr(started.uri), size = noQr ? null : qrBlockSize(qrText);
  return instruction + '\n'
    + 'If the Syncky app is older than 0.3.0, update it from the App Store first.\n\n'
    + (showMedia ? 'The one exception to file paths: copy this MEDIA line unchanged as the first line of your reply, in plain text with no code block or backticks, so the chat shows the QR image. If your host sends images with a tool instead, send this file with it first. Do not make a QR image yourself.\nMEDIA:' + png + '\n' : '')
    + (noQr || !publicPairing ? '' : showMedia
      ? `Text QR fallback: if the image cannot be sent, the owner says it did not arrive, or they ask for the QR as text, paste it unchanged. It is ${size.lines} lines of ${size.width} characters.\n`
      : `The QR block is ${size.lines} lines of ${size.width} characters; paste it unchanged.\n`)
    + (noQr ? '' : '```text\n' + qrText + '```\n\n')
    + (publicPairing ? 'Pairing link (open on the iPhone with Syncky Health):\n' : 'Pairing link (open on the iPhone with Syncky Health, single use):\n') + started.uri + '\n'
    + (started.code ? (publicPairing ? 'Pairing code (for the owner: show it in this chat, they pick it on the iPhone): ' : 'Pairing code: ') + started.code + '\n' : '')
    + 'Link expires: ' + ownerExpiry(started.expires_at) + '\n\n'
    + PAIRING_LIMITS_NOTICE
    + (showPng && !showMedia ? 'QR PNG: ' + png + '\n' : pngRequested && !png ? 'QR PNG: not written (the file exists or the path cannot be written)\n' : '')
    + (started.qr_svg ? 'QR SVG: ' + started.qr_svg + '\n' : '')
    + (noQr && !showMedia ? `Run \`pair --show-qr${noQrPng ? ' --no-qr-png' : ''}\` with the same runner for this home, omitting \`--no-qr\`, and show the QR block in this chat before replying.\n` : '');
}
