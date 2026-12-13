// Decodes the phone's H.264 stream with the browser's built-in (hardware) decoder and draws
// the frames onto a canvas, paced by FramePacer so uneven Wi-Fi delivery doesn't look choppy.
import { FramePacer } from './pacer.js';

// Decoded frames waiting to be shown; beyond this, drop the oldest. Must hold the largest
// cushion (120 ms) at 120 fps with room to spare.
const MAX_QUEUE = 30;

/** Build a WebCodecs codec string ("avc1.PPCCLL") from the SPS in an Annex B config packet. */
export function avcCodecString(annexB) {
  for (let i = 0; i + 4 < annexB.length; i++) {
    if (annexB[i] === 0 && annexB[i + 1] === 0 && annexB[i + 2] === 1) {
      const nalType = annexB[i + 3] & 0x1f;
      if (nalType === 7 && i + 6 < annexB.length) {
        const hex = (b) => b.toString(16).padStart(2, '0');
        return `avc1.${hex(annexB[i + 4])}${hex(annexB[i + 5])}${hex(annexB[i + 6])}`;
      }
    }
  }
  return null;
}

export class VideoPlayer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{onFirstFrame?:()=>void, onError?:(err:Error)=>void, onBacklog?:()=>void}} hooks
   */
  constructor(canvas, hooks = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.hooks = hooks;
    this.decoder = null;
    this.config = null; // pending SPS/PPS, prepended to the next key frame
    this.needKeyFrame = true;
    this.framesShown = 0;
    this.pacer = new FramePacer();
    this.queue = []; // { frame: VideoFrame, at: ms }
    this.stats = { shown: 0, skipped: 0, received: 0 };
    this.raf = requestAnimationFrame(this.#tick);
  }

  #tick = (now) => {
    this.raf = requestAnimationFrame(this.#tick);
    // Show the newest frame that is due; older due frames were superseded within this refresh.
    let due = null;
    while (this.queue.length && this.queue[0].at <= now) {
      if (due) {
        due.frame.close();
        this.stats.skipped++;
      }
      due = this.queue.shift();
    }
    if (due) this.#draw(due.frame);
  };

  #enqueue(frame) {
    this.stats.received++;
    const now = performance.now();
    let at = this.pacer.schedule(frame.timestamp / 1000, now);
    if (at > now + 1000) {
      // Clock jump (e.g. the phone restarted its encoder after rotating): start over.
      this.pacer.reset();
      at = this.pacer.schedule(frame.timestamp / 1000, now);
    }
    this.queue.push({ frame, at });
    while (this.queue.length > MAX_QUEUE) {
      this.queue.shift().frame.close();
      this.stats.skipped++;
    }
  }

  /** Added delay right now (ms), for the stats readout. */
  get bufferMs() {
    return this.pacer.delay;
  }

  #createDecoder(codec) {
    this.decoder?.state !== 'closed' && this.decoder?.close();
    this.decoder = new VideoDecoder({
      output: (frame) => this.#enqueue(frame),
      error: (err) => {
        this.needKeyFrame = true;
        this.hooks.onError?.(err);
      },
    });
    // No `description` means the decoder expects Annex B, which is what Android's encoder sends.
    this.decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'no-preference' });
  }

  #draw(frame) {
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(frame, 0, 0, w, h);
    frame.close();
    this.stats.shown++;
    if (this.framesShown++ === 0) this.hooks.onFirstFrame?.();
  }

  /** @param {{config:boolean,keyFrame:boolean,pts:number,data:Uint8Array}} packet */
  push(packet) {
    if (packet.config) {
      const codec = avcCodecString(packet.data);
      if (codec) this.#createDecoder(codec);
      this.config = packet.data;
      this.needKeyFrame = true;
      return;
    }
    if (packet.keyFrame && (!this.decoder || this.decoder.state !== 'configured')) {
      // Some encoders put SPS/PPS inside the key frame instead of a separate config packet.
      const codec = avcCodecString(packet.data);
      if (codec) this.#createDecoder(codec);
    }
    if (!this.decoder || this.decoder.state !== 'configured') return;

    let data = packet.data;
    if (packet.keyFrame) {
      if (this.config) {
        data = new Uint8Array(this.config.length + packet.data.length);
        data.set(this.config, 0);
        data.set(packet.data, this.config.length);
        this.config = null;
      }
      this.needKeyFrame = false;
    } else if (this.needKeyFrame) {
      return; // can't decode a delta frame without its key frame
    }

    // If the decoder falls far behind, dropping single delta frames would corrupt the picture
    // (later frames reference them). Instead drop everything and ask the phone for a fresh
    // key frame, so latency can't keep growing.
    if (!packet.keyFrame && this.decoder.decodeQueueSize > 30) {
      this.needKeyFrame = true;
      this.hooks.onBacklog?.();
      return;
    }

    this.decoder.decode(new EncodedVideoChunk({
      type: packet.keyFrame ? 'key' : 'delta',
      timestamp: packet.pts,
      data,
    }));
  }

  close() {
    cancelAnimationFrame(this.raf);
    for (const q of this.queue) q.frame.close();
    this.queue = [];
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
  }
}
