// Passes raw microphone samples to the page in ~43 ms blocks (2048 samples), each with the
// audio-graph frame of its first sample, so a take can be lined up with music that was
// started at a known graph time.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.fill = 0;
    this.frame = 0; // graph frame of buffer[0]
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      let i = 0;
      while (i < channel.length) {
        if (this.fill === 0) this.frame = currentFrame + i;
        const n = Math.min(channel.length - i, this.buffer.length - this.fill);
        this.buffer.set(channel.subarray(i, i + n), this.fill);
        this.fill += n;
        i += n;
        if (this.fill === this.buffer.length) {
          this.port.postMessage({ block: this.buffer, frame: this.frame }, [this.buffer.buffer]);
          this.buffer = new Float32Array(2048);
          this.fill = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('purevox-recorder', Recorder);
