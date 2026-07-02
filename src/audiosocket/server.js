// AudioSocket TCP server.
//
// Asterisk's externalMedia/AudioSocket leg connects OUT to this server (we are
// the TCP listener; Asterisk is the client). On connect Asterisk first sends a
// 0x01 UUID frame identifying the call; we use that to hand the connection to
// the matching CallSession.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { FrameParser, TYPE, encodeAudio, encodeTerminate, SLIN_FRAME_BYTES } from './frame.js';
import { child } from '../util/log.js';

const log = child({ mod: 'audiosocket' });

/**
 * Wraps a single AudioSocket TCP connection.
 * Events:
 *   'uuid'  (uuid: string)        - emitted once, when Asterisk announces the stream id
 *   'audio' (pcm: Buffer)         - inbound 8 kHz mono 16-bit LE PCM (one ~20ms frame)
 *   'dtmf'  (digit: string)       - inbound DTMF from the far end
 *   'close' ()                    - socket closed
 */
export class AudioSocketConnection extends EventEmitter {
  /** @param {net.Socket} socket */
  constructor(socket) {
    super();
    this.socket = socket;
    this.uuid = null;
    this._parser = new FrameParser();

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => log.warn({ err: err.message }, 'socket error'));
    socket.once('close', () => this.emit('close'));
  }

  _onData(chunk) {
    this._parser.push(chunk, (msg) => {
      switch (msg.type) {
        case TYPE.UUID: {
          // 16 raw bytes -> canonical 8-4-4-4-12 hex string
          const hex = msg.payload.toString('hex');
          this.uuid =
            hex.length === 32
              ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
              : hex;
          this.emit('uuid', this.uuid);
          break;
        }
        case TYPE.AUDIO:
          this.emit('audio', msg.payload);
          break;
        case TYPE.DTMF:
          this.emit('dtmf', msg.payload.toString('ascii'));
          break;
        case TYPE.ERROR:
          log.warn({ uuid: this.uuid, code: msg.payload.toString('hex') }, 'audiosocket error frame');
          break;
        case TYPE.TERMINATE:
          this.socket.end();
          break;
        default:
          log.debug({ type: msg.type }, 'unknown frame type');
      }
    });
  }

  /**
   * Send one 8 kHz mono 16-bit LE PCM frame to the call. Should be exactly
   * SLIN_FRAME_BYTES (320) bytes for steady 20ms pacing.
   * @param {Buffer} pcm
   */
  writeAudio(pcm) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    return this.socket.write(encodeAudio(pcm));
  }

  /** Politely terminate the stream, then close the socket. */
  terminate() {
    if (!this.socket.destroyed && this.socket.writable) {
      try {
        this.socket.write(encodeTerminate());
      } catch {
        /* ignore */
      }
    }
    this.socket.end();
  }
}

/**
 * Starts the AudioSocket TCP server.
 *
 * Connections are buffered by UUID. CallSession claims a connection with
 * waitForConnection(uuid). This avoids a race where audio arrives before the
 * session has registered its handlers.
 */
export class AudioSocketServer extends EventEmitter {
  constructor({ host, port }) {
    super();
    this.host = host;
    this.port = port;
    /** @type {Map<string, AudioSocketConnection>} unclaimed connections by uuid */
    this._pending = new Map();
    /** @type {Map<string, (conn: AudioSocketConnection) => void>} waiters by uuid */
    this._waiters = new Map();
    this._server = net.createServer((socket) => this._onConnection(socket));
  }

  listen() {
    return new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen(this.port, this.host, () => {
        log.info({ host: this.host, port: this.port }, 'AudioSocket server listening');
        resolve();
      });
    });
  }

  _onConnection(socket) {
    socket.setNoDelay(true);
    const conn = new AudioSocketConnection(socket);
    conn.once('uuid', (uuid) => {
      const waiter = this._waiters.get(uuid);
      if (waiter) {
        this._waiters.delete(uuid);
        waiter(conn);
      } else {
        // Session not ready yet; stash until claimed (or dropped on close).
        this._pending.set(uuid, conn);
        conn.once('close', () => {
          if (this._pending.get(uuid) === conn) this._pending.delete(uuid);
        });
      }
    });
  }

  /**
   * Resolve with the AudioSocketConnection whose UUID matches, whether it has
   * already connected or connects within `timeoutMs`.
   * @param {string} uuid
   * @param {number} [timeoutMs]
   * @returns {Promise<AudioSocketConnection>}
   */
  waitForConnection(uuid, timeoutMs = 15000) {
    const existing = this._pending.get(uuid);
    if (existing) {
      this._pending.delete(uuid);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._waiters.delete(uuid);
        reject(new Error(`AudioSocket connection for ${uuid} timed out`));
      }, timeoutMs);
      this._waiters.set(uuid, (conn) => {
        clearTimeout(timer);
        resolve(conn);
      });
    });
  }

  close() {
    this._server.close();
  }
}

export { SLIN_FRAME_BYTES };
