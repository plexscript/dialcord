// Streaming sentence splitter for the voice agent. The agent's reply arrives as
// incremental text deltas; we emit speakable chunks as soon as a sentence
// completes, so TTS can start before the whole reply is generated.
//
// A chunk is emitted on . ! ? … or newline once it's at least `minLen` chars
// (so "Yes." doesn't become its own micro-synth). A boundary punctuation only
// counts when followed by another char, so decimals ("3.14") aren't split. If a
// run grows past `hardCap` with no boundary, it force-flushes at the last space
// to keep first-audio latency bounded.

const BOUNDARY = new Set(['.', '!', '?', '…', '\n']);

export function createSentenceSplitter({ minLen = 18, hardCap = 240, onSentence } = {}) {
  let buffer = '';

  const emit = (s) => {
    const t = s.trim();
    if (t) onSentence(t);
  };

  const scan = (final) => {
    // Pull off as many complete sentences as are available.
    for (;;) {
      let cut = -1;
      for (let i = 0; i < buffer.length; i++) {
        const c = buffer[i];
        if (!BOUNDARY.has(c)) continue;
        // Newline is always a boundary. For . ! ? … require a following char
        // (unless we're finalizing) so we don't split mid-token / mid-number.
        const hasNext = i + 1 < buffer.length;
        if (c !== '\n' && !final && !hasNext) break; // wait for more text
        if (c !== '\n' && hasNext && /[0-9]/.test(buffer[i + 1]) && /[0-9]/.test(buffer[i - 1] || '')) {
          continue; // decimal like 3.14 — not a boundary
        }
        if (i + 1 >= minLen || final) { cut = i; break; }
      }
      if (cut === -1) break;
      emit(buffer.slice(0, cut + 1));
      buffer = buffer.slice(cut + 1);
    }

    // Bound latency: if a single run got long with no punctuation, flush at a space.
    if (!final && buffer.length > hardCap) {
      const sp = buffer.lastIndexOf(' ', hardCap);
      const at = sp > minLen ? sp : hardCap;
      emit(buffer.slice(0, at));
      buffer = buffer.slice(at);
    }
  };

  return {
    push(delta) {
      if (!delta) return;
      buffer += delta;
      scan(false);
    },
    flush() {
      scan(true);
      if (buffer.trim()) emit(buffer);
      buffer = '';
    },
  };
}
