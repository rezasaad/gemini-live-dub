/**
 * pcm-tap.js — AudioWorklet that taps the capture graph and emits 16 kHz mono PCM16.
 *
 * The input graph may run at 48 kHz (tab audio) or at whatever rate the mic
 * gives us, so the worklet resamples to the rate the Gemini Live API expects
 * on the wire (16 kHz) and posts fixed 100 ms frames back to the page.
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
    this.base = 0; // global index of buf[0]
    this.total = 0; // total input samples seen
    this.outPos = 0; // next output position, in input samples

    this.frame = new Float32Array(this.frameSize);
    this.frameLen = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch || !ch.length) return true;

    if (this.bufLen + ch.length > this.buf.length) {
      const grown = new Float32Array(Math.max(this.buf.length * 2, this.bufLen + ch.length));
      grown.set(this.buf.subarray(0, this.bufLen));
      this.buf = grown;
    }
    this.buf.set(ch, this.bufLen);
    this.bufLen += ch.length;
    this.total += ch.length;

    // Resample (linear interpolation) into 100 ms frames.
    while (this.outPos + 1 < this.total && this.frameLen < this.frameSize) {
      const i0 = Math.floor(this.outPos);
      const frac = this.outPos - i0;
      const gi = i0 - this.base;
      const a = this.buf[gi];
      const b = this.buf[gi + 1];
      this.frame[this.frameLen++] = a + (b - a) * frac;
      this.outPos += this.ratio;
    }

    // Release input samples that are fully consumed.
    const consumed = Math.floor(this.outPos) - this.base;
    if (consumed > 0) {
      this.buf.copyWithin(0, consumed, this.bufLen);
      this.bufLen -= consumed;
      this.base += consumed;
    }

    if (this.frameLen === this.frameSize) {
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

    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
