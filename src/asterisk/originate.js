// Place an outbound call wired to an AudioSocket external-media leg, using the
// ARI "create -> early-bridge -> dial" pattern so the caller hears EARLY MEDIA
// (carrier ringback, IVR prompts, "number not in service") while it's ringing,
// not just after answer.
//
// 1. channels.create — make the trunk channel and put it in our Stasis app
//    WITHOUT dialing yet (state: Down).
// 2. channels.externalMedia — the AudioSocket leg (connects to our TCP server).
// 3. Bridge both legs now ("early bridging" — Asterisk passes early media
//    through transparently).
// 4. channels.dial — actually place the call. Ringback/early media immediately
//    flows trunk -> bridge -> AudioSocket -> bot -> Discord, and the same bridge
//    carries the live audio once the far end answers.
//
// Ref: https://www.asterisk.org/asterisk-14-ari-create-bridge-dial/

import crypto from 'node:crypto';
import { child } from '../util/log.js';

const log = child({ mod: 'originate' });

// ARI HTTP calls have no built-in timeout; if Asterisk is wedged they hang
// forever and the call panel gets stuck at "Connecting". Race each against a
// timeout so a bad PBX surfaces as a clear error instead of hanging.
function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Asterisk timed out on ${what} — the PBX may be wedged; restart it with ./scripts/asterisk.sh start`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {import('./ari.js').Ari} ari
 * @param {object} opts
 * @param {string} opts.endpoint   PJSIP endpoint/trunk name (e.g. 'narayana')
 * @param {string} opts.number     destination, digits only or E.164
 * @param {string} [opts.callerId]
 * @param {string} opts.audioHost  AudioSocket host Asterisk should dial back to
 * @param {number} opts.audioPort
 * @param {number} [opts.answerTimeoutMs]
 * @returns {Promise<{uuid:string, trunkId:string, extId:string, bridge:any, externalChannel:any}>}
 */
export async function placeCall(ari, { endpoint, number, callerId, audioHost, audioPort, answerTimeoutMs = 60000 }) {
  const client = ari.client;
  const uuid = crypto.randomUUID();
  const trunkId = crypto.randomUUID();
  const extId = crypto.randomUUID();
  // narayana (like most international SIP trunks) wants the destination in
  // international digits without a leading '+'.
  const dialDigits = String(number).replace(/^\+/, '');
  const dialString = `PJSIP/${dialDigits}@${endpoint}`;

  log.info({ dialString, trunkId, uuid }, 'creating outbound call (early-media bridge)');

  const ARI_TIMEOUT = 10000; // any single ARI setup call should be near-instant

  // 1. Create the trunk channel in Stasis, but DON'T dial yet.
  await withTimeout(
    client.channels.create({
      endpoint: dialString,
      app: ari.app,
      appArgs: 'trunk',
      channelId: trunkId,
      callerId: callerId || undefined,
      formats: 'ulaw',
    }),
    ARI_TIMEOUT,
    'channels.create',
  );

  // 2. External media (AudioSocket) leg.
  const externalChannel = await withTimeout(
    client.channels.externalMedia({
      app: ari.app,
      channelId: extId,
      external_host: `${audioHost}:${audioPort}`,
      encapsulation: 'audiosocket',
      transport: 'tcp',
      connection_type: 'client',
      format: 'slin', // 8 kHz signed linear == AudioSocket 0x10
      data: uuid,
      direction: 'both',
    }),
    ARI_TIMEOUT,
    'channels.externalMedia',
  );

  // 3. Mixing bridge with both legs (early bridging).
  const bridge = client.Bridge();
  await withTimeout(bridge.create({ type: 'mixing' }), ARI_TIMEOUT, 'bridge.create');
  await withTimeout(bridge.addChannel({ channel: [trunkId, extId] }), ARI_TIMEOUT, 'bridge.addChannel');
  log.info({ bridgeId: bridge.id }, 'bridge created (trunk not yet dialed)');

  // 4. Place the call. Do NOT await — in this ARI client, dial() resolves only
  // when the call *completes* (answer/busy/timeout), so awaiting it here would
  // block all the audio + ringback setup that follows. We just kick it off; the
  // answer is detected via ChannelStateChange events.
  client.channels
    .dial({ channelId: trunkId, timeout: Math.ceil(answerTimeoutMs / 1000) })
    .catch((err) => log.warn({ err: err.message, trunkId }, 'dial failed'));
  log.info({ trunkId }, 'dialing — early media bridged to Discord');

  return { uuid, trunkId, extId, bridge, externalChannel };
}
