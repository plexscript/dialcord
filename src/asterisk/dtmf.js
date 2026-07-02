// Send DTMF (touch-tones) to the far end of a call.

import { child } from '../util/log.js';

const log = child({ mod: 'dtmf' });

const VALID = /^[0-9A-D*#]+$/i;

// DTMF dual-tone frequencies (Hz) per key.
const DTMF_FREQ = {
  '1': '697+1209', '2': '697+1336', '3': '697+1477', A: '697+1633',
  '4': '770+1209', '5': '770+1336', '6': '770+1477', B: '770+1633',
  '7': '852+1209', '8': '852+1336', '9': '852+1477', C: '852+1633',
  '*': '941+1209', '0': '941+1336', '#': '941+1477', D: '941+1633',
};

/**
 * @param {import('./ari.js').Ari} ari
 * @param {string} channelId  the trunk channel (far-end leg)
 * @param {string} digits     e.g. "1234#"
 */
export async function sendDtmf(ari, channelId, digits) {
  if (!VALID.test(digits)) throw new Error(`invalid DTMF digits: ${digits}`);
  log.info({ channelId, digits }, 'sending DTMF');
  await ari.client.channels.sendDTMF({
    channelId,
    dtmf: digits,
    duration: 200, // ms per digit
    between: 100, // ms gap
  });
}

/** Build an Asterisk `tone:` media URI that plays the DTMF tone(s) audibly. */
export function dtmfToneMedia(digits) {
  const parts = [];
  for (const ch of String(digits).toUpperCase()) {
    const f = DTMF_FREQ[ch];
    if (f) parts.push(`${f}/200`); // 200ms per tone
  }
  return parts.length ? `tone:${parts.join(',0/80,')}` : null; // 80ms gaps
}

/**
 * Play the DTMF tone(s) into the bridge so everyone (Discord + the far end)
 * hears the keypad, like a real phone. Audible feedback only — the actual
 * signaling goes via sendDtmf().
 * @param {import('./ari.js').Ari} ari
 * @param {string} bridgeId
 * @param {string} digits
 */
export async function playDtmfTones(ari, bridgeId, digits) {
  const media = dtmfToneMedia(digits);
  if (!media) return;
  const count = [...String(digits).toUpperCase()].filter((c) => DTMF_FREQ[c]).length;
  // tone segments (200ms) + gaps (80ms) + a little buffer
  const durationMs = count * 200 + Math.max(0, count - 1) * 80 + 120;
  const pb = await ari.client.bridges.play({ bridgeId, media });
  // `tone:` playback loops forever, so stop it once the sequence has played once.
  setTimeout(() => {
    ari.client.playbacks.stop({ playbackId: pb.id }).catch(() => {});
  }, durationMs);
}
