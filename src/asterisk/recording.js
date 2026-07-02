// Record the bridged conversation via ARI bridge recording.
//
// Files land in Asterisk's recording directory
// (/var/spool/asterisk/recording/<name>.wav), which docker-compose mounts to
// ./data/recordings on the host.
//
// NOTE: recording calls carries legal/consent obligations — see README.

import { child } from '../util/log.js';

const log = child({ mod: 'recording' });

/**
 * @param {import('./ari.js').Ari} ari
 * @param {string} bridgeId
 * @param {string} name  recording name (no extension)
 * @returns {Promise<any|null>} the LiveRecording, or null if it failed
 */
export async function startBridgeRecording(ari, bridgeId, name) {
  try {
    const rec = await ari.client.bridges.record({
      bridgeId,
      name,
      format: 'wav',
      ifExists: 'overwrite',
      beep: false,
    });
    log.info({ bridgeId, name }, 'recording started');
    return rec;
  } catch (err) {
    log.error({ err: err?.message, bridgeId }, 'failed to start recording');
    return null;
  }
}

/**
 * @param {import('./ari.js').Ari} ari
 * @param {string} recordingName
 */
export async function stopRecording(ari, recordingName) {
  if (!recordingName) return;
  try {
    await ari.client.recordings.stop({ recordingName });
    log.info({ recordingName }, 'recording stopped');
  } catch (err) {
    // Often already stopped because the bridge/channels went away first.
    log.debug({ err: err?.message, recordingName }, 'stopRecording (ignored)');
  }
}
