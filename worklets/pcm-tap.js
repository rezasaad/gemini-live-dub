/**
 * pcm-tap.js — AudioWorklet that taps the capture graph and emits 16 kHz mono PCM16.
 *
 * Downmixes multi-channel input to mono, resamples to 16 kHz when the capture
 * AudioContext runs at another rate, and posts fixed 100 ms Int16 frames.
 */
class PcmTap extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.outRate = opts.outRate || 16000;
    this.frameSize = opts.frameSize || 1600; // 100 ms @ 16 kHz
    this.ratio = sampleRate / this.outRate;

    this.buf = new Float32Array(16384);
    this.bufLen = 0;
    this.outPos = 0; // next output sample position relative to buf[0]

    this.frame = new Float32Array(this.frameSize);
    this.frameLen = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0] || !input[0].length) return true;

    const numCh = input.length;
    const len = input[0].length;

    if (this.bufLen + len > this.buf.length) {
      const grown = new Float32Array(Math.max(this.buf.length * 2, this.bufLen + len));
      grown.set(this.buf.subarray(0, this.bufLen));
      this.buf = grown;
    }

    if (numCh === 1) {
      this.buf.set(input[0], this.bufLen);
    } else {
      const scale = 1 / numCh;
      for (let i = 0; i < len; i++) {
        let sum = 0;
        for (let c = 0; c < numCh; c++) {
          sum += input[c][i] || 0;
        }
        this.buf[this.bufLen + i] = sum * scale;
      }
    }
    this.bufLen += len;

    // Resample (linear interpolation) into 100 ms frames.
    while (this.outPos + 1 < this.bufLen) {
      const i0 = Math.floor(this.outPos);
      const frac = this.outPos - i0;
      const a = this.buf[i0];
      const b = this.buf[i0 + 1];
      this.frame[this.frameLen++] = a + (b - a) * frac;
      this.outPos += this.ratio;

      if (this.frameLen === this.frameSize) {
        this.emitFrame();
      }
    }

    // Discard consumed input samples and keep outPos relative to buf[0].
    const consumed = Math.floor(this.outPos);
    if (consumed > 0) {
      this.buf.copyWithin(0, consumed, this.bufLen);
      this.bufLen -= consumed;
      this.outPos -= consumed;
    }

    return true;
  }

  emitFrame() {
    const pcm = new Int16Array(this.frameSize);
    let peak = 0;
    let sum = 0;
    for (let i = 0; i < this.frameSize; i++) {
      const v = this.frame[i];
      const clamped = v > 1 ? 1 : v < -1 ? -1 : v;
      pcm[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      const abs = clamped < 0 ? -clamped : clamped;
      if (abs > peak) peak = abs;
      sum += clamped * clamped;
    }
    const rms = Math.sqrt(sum / this.frameSize);
    this.frameLen = 0;
    this.port.postMessage({ pcm: pcm.buffer, rms: rms, peak: peak }, [pcm.buffer]);
  }
}

registerProcessor('pcm-tap', PcmTap);
