// Plays the phone's Opus audio stream: WebCodecs decodes each packet, Web Audio schedules
// the samples back to back with a small cushion so Wi-Fi jitter doesn't cause gaps.

const TARGET_DELAY = 0.06; // seconds of audio kept queued ahead of playback
const MAX_DELAY = 0.25; // if we fall this far behind, drop audio to catch up

export class AudioPlayer {
  constructor() {
    this.ctx = null;
    this.gain = null;
    this.decoder = null;
    this.nextTime = 0;
    this.muted = false;
    this.configured = false;
  }

  #ensureContext() {
    if (this.ctx) return;
    this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.muted ? 0 : 1;
    this.gain.connect(this.ctx.destination);
  }

  #configure(description) {
    this.#ensureContext();
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = new AudioDecoder({
      output: (data) => this.#play(data),
      error: (err) => {
        console.warn('Audio decoder error:', err);
        this.configured = false;
      },
    });
    const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };
    if (description) config.description = description;
    this.decoder.configure(config);
    this.configured = true;
  }

  /** @param {{config:boolean,pts:number,data:Uint8Array}} packet */
  push(packet) {
    if (packet.config) {
      // The config packet is the OpusHead header, which the decoder takes as `description`.
      this.#configure(packet.data);
      return;
    }
    if (!this.configured) this.#configure();
    if (this.decoder.state !== 'configured') return;
    this.decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: packet.pts, data: packet.data }));
  }

  #play(data) {
    const { ctx } = this;
    const frames = data.numberOfFrames;
    const channels = data.numberOfChannels;
    const buffer = ctx.createBuffer(channels, frames, data.sampleRate);
    for (let ch = 0; ch < channels; ch++) {
      const plane = new Float32Array(frames);
      data.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
      buffer.copyToChannel(plane, ch);
    }
    data.close();

    const now = ctx.currentTime;
    if (this.nextTime < now + 0.005) {
      // Underrun (start, or a gap in the stream): restart with a small cushion.
      this.nextTime = now + TARGET_DELAY;
    } else if (this.nextTime > now + MAX_DELAY) {
      // Too much queued (e.g. after a Wi-Fi hiccup delivered a burst): drop to keep in sync with video.
      return;
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gain);
    src.start(this.nextTime);
    this.nextTime += buffer.duration;
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.gain) this.gain.gain.value = muted ? 0 : 1;
  }

  close() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.ctx?.close();
  }
}
