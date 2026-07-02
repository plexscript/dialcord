// AudioSocket wire protocol framing.
//
// Each message = 3-byte header + payload:
//   [ type: 1 byte ][ length: 2 bytes BIG-endian ][ payload: <length> bytes ]
//
// IMPORTANT: the header length is BIG-endian (network order), but the PCM audio
// samples carried inside a 0x10 payload are signed 16-bit LITTLE-endian.
//
// Ref: https://docs.asterisk.org/Latest_API/API_Documentation/Dialplan_Applications/AudioSocket/
//      https://github.com/CyCoreSystems/audiosocket

export const TYPE = {
  TERMINATE: 0x00, // hang up / close (payload empty)
  UUID: 0x01, // 16-byte stream UUID (Asterisk sends first on connect)
  DTMF: 0x03, // 1 ASCII digit
  AUDIO: 0x10, // SLIN: 8 kHz mono 16-bit LE PCM
  ERROR: 0xff,
};

// 8 kHz mono, 16-bit, 20 ms frame => 160 samples * 2 bytes.
export const SLIN_FRAME_BYTES = 320;

/**
 * Encode a single AudioSocket message.
 * @param {number} type one of TYPE.*
 * @param {Buffer} [payload]
 * @returns {Buffer}
 */
export function encodeFrame(type, payload = Buffer.alloc(0)) {
  const header = Buffer.allocUnsafe(3);
  header.writeUInt8(type, 0);
  header.writeUInt16BE(payload.length, 1);
  return Buffer.concat([header, payload], 3 + payload.length);
}

/** Convenience: wrap 8 kHz mono PCM as an audio frame. */
export function encodeAudio(pcm) {
  return encodeFrame(TYPE.AUDIO, pcm);
}

/** Convenience: the terminate message (00 00 00). */
export function encodeTerminate() {
  return encodeFrame(TYPE.TERMINATE);
}

/**
 * Incremental parser for the AudioSocket byte stream. Feed it chunks from the
 * socket; it emits complete { type, payload } messages via the callback.
 */
export class FrameParser {
  constructor() {
    this._buf = Buffer.alloc(0);
  }

  /**
   * @param {Buffer} chunk
   * @param {(msg: {type: number, payload: Buffer}) => void} onMessage
   */
  push(chunk, onMessage) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    while (this._buf.length >= 3) {
      const type = this._buf.readUInt8(0);
      const len = this._buf.readUInt16BE(1);
      if (this._buf.length < 3 + len) break; // wait for more bytes
      const payload = this._buf.subarray(3, 3 + len);
      onMessage({ type, payload });
      this._buf = this._buf.subarray(3 + len);
    }
  }
}
