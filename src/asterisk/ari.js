// ARI (Asterisk REST Interface) connection + event dispatch.
//
// Wraps node-ari-client. Re-emits the channel events we care about, keyed by
// channel id, so a CallSession can await/listen for just its own channels:
//   'start:<id>' (channel)   - channel entered our Stasis app (answered)
//   'dtmf:<id>'  (digit)     - DTMF received on the channel
//   'end:<id>'   ()          - channel left Stasis / was destroyed

import ariClient from 'ari-client';
import { EventEmitter } from 'node:events';
import { child } from '../util/log.js';

const log = child({ mod: 'ari' });

export class Ari extends EventEmitter {
  constructor(client, appName) {
    super();
    this.client = client;
    this.app = appName;
    this.setMaxListeners(0);
    /** @type {Map<string, (channel: any) => void>} one-shot StasisStart waiters */
    this._startWaiters = new Map();
  }

  static async connect({ url, username, password, app }) {
    const client = await ariClient.connect(url, username, password);
    const ari = new Ari(client, app);
    ari._wire();
    await client.start(app);
    log.info({ app, url }, 'ARI connected; Stasis app started');
    return ari;
  }

  _wire() {
    this.client.on('StasisStart', (event, channel) => {
      const waiter = this._startWaiters.get(channel.id);
      if (waiter) {
        this._startWaiters.delete(channel.id);
        waiter(channel);
      }
      this.emit(`start:${channel.id}`, channel, event);
    });

    this.client.on('ChannelDtmfReceived', (event, channel) => {
      this.emit(`dtmf:${channel.id}`, event.digit);
    });

    // 'Up' means the far end answered; used to stop the ringback tone.
    this.client.on('ChannelStateChange', (event, channel) => {
      this.emit(`state:${channel.id}`, channel.state);
    });

    // Fires when a recording is fully written to disk.
    this.client.on('RecordingFinished', (event, recording) => {
      this.emit(`rec:${recording.name}`, recording);
    });

    const onGone = (event, channel) => this.emit(`end:${channel.id}`);
    this.client.on('StasisEnd', onGone);
    this.client.on('ChannelDestroyed', onGone);

    this.client.on('error', (err) => log.error({ err: err?.message }, 'ARI client error'));
  }

  /**
   * Resolve when the given channel id enters our Stasis app.
   * @param {string} channelId
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  waitStasisStart(channelId, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._startWaiters.delete(channelId);
        reject(new Error(`StasisStart for ${channelId} timed out (no answer?)`));
      }, timeoutMs);
      this._startWaiters.set(channelId, (channel) => {
        clearTimeout(timer);
        resolve(channel);
      });
    });
  }
}
