// Steady 20 ms pacer for the Discord -> Phone leg.
//
// AudioSocket expects a constant frame cadence; gaps cause audible glitches on
// the phone. This drives onTick() every `intervalMs`, correcting for timer
// drift so the long-run rate stays at exactly one frame per interval.

// Phone->Discord latency is bounded in callSession by dropping frames when the
// PassThrough backlog exceeds a cap (see PLAYBACK_CAP_BYTES).
export const PLAYBACK_CAP_BYTES = Math.round((200 / 1000) * 48000 * 2 * 2); // ~200ms @ 48k stereo

export class Pacer {
  /**
   * @param {number} intervalMs
   * @param {() => void} onTick
   */
  constructor(intervalMs, onTick) {
    this.intervalMs = intervalMs;
    this.onTick = onTick;
    this._timer = null;
    this._next = 0;
  }

  start() {
    if (this._timer) return;
    this._next = Date.now() + this.intervalMs;
    const loop = () => {
      const now = Date.now();
      // Emit as many frames as wall-clock says we owe (usually exactly one),
      // so a late timer catches up instead of slowly drifting behind.
      let guard = 0;
      while (now >= this._next && guard < 5) {
        try {
          this.onTick();
        } catch {
          /* keep the pacer alive */
        }
        this._next += this.intervalMs;
        guard++;
      }
      const delay = Math.max(0, this._next - Date.now());
      this._timer = setTimeout(loop, delay);
    };
    this._timer = setTimeout(loop, this.intervalMs);
  }

  stop() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }
}
