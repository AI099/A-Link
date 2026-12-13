// Adaptive jitter buffer for video frames.
//
// Frames reach the PC with uneven delays (Wi-Fi power saving, retransmissions). Showing each one
// the moment it arrives turns every late frame into a visible hitch. Instead, each frame is shown
// at   capture time + fastest observed transit + a small cushion,
// where the cushion follows how much the delay has recently varied: near zero on a clean link,
// larger (up to MAX_DELAY_MS) on a spiky one, then easing back down once things calm.

const WINDOW_MS = 4000; // how much recent history to learn from
const MAX_DELAY_MS = 120; // never add more lag than this
const DECAY = 0.01; // per frame: how quickly the cushion shrinks after a rough patch
const PERCENTILE = 0.95; // cover all but the worst 5% of late frames

export class FramePacer {
  constructor() {
    this.samples = []; // { t: arrival ms, d: arrival ms - capture ms }
    this.delay = 0;
    this.baseline = null;
  }

  reset() {
    this.samples = [];
    this.delay = 0;
    this.baseline = null;
  }

  /**
   * @param {number} ptsMs capture time on the phone's clock (only differences matter)
   * @param {number} nowMs arrival time on the PC's clock
   * @returns {number} when to show the frame, on the PC's clock
   */
  schedule(ptsMs, nowMs) {
    const d = nowMs - ptsMs;
    const s = this.samples;
    s.push({ t: nowMs, d });
    while (s.length && s[0].t < nowMs - WINDOW_MS) s.shift();

    let base = Infinity;
    for (const x of s) if (x.d < base) base = x.d;
    this.baseline = base;

    const lateness = s.map((x) => x.d - base).sort((a, b) => a - b);
    const target = Math.min(MAX_DELAY_MS, lateness[Math.floor((lateness.length - 1) * PERCENTILE)] ?? 0);
    // Grow at once when the link gets rough; shrink gently so one quiet second doesn't
    // immediately expose the next spike.
    this.delay = target > this.delay ? target : this.delay + (target - this.delay) * DECAY;

    return ptsMs + base + this.delay;
  }
}
