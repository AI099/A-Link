// Parsers for the scrcpy v5.1 socket protocol (see scrcpy doc/develop.md, "Protocol").
//
// Video socket (the first socket, so it also carries the device name):
//   device name   64 bytes, UTF-8, NUL padded
//   codec id      u32 (0 = stream disabled, 1 = configuration error)
//   then packets, each starting with a 12-byte header:
//     session packet: bit 63 set; bit 0 of byte 3 = "client resized"; then u32 width, u32 height
//     media packet:   bit 63 clear; bit 62 = config; bit 61 = key frame; bits 0-60 = PTS; then u32 size + payload
//
// Control socket, device -> computer messages:
//   0 CLIPBOARD      u32 length + UTF-8 text
//   1 ACK_CLIPBOARD  u64 sequence
//   2 UHID_OUTPUT    u16 id + u16 size + data

export const CODECS = {
  0x68323634: 'h264',
  0x68323635: 'h265',
  0x00617631: 'av1',
  0x00767038: 'vp8',
  0x00767039: 'vp9',
};

export const AUDIO_CODECS = {
  0x6f707573: 'opus',
  0x00616163: 'aac',
  0x666c6163: 'flac',
  0x00726177: 'raw',
};

/** Accumulates socket chunks and hands out exact-length reads. */
class ByteQueue {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }
  push(chunk) {
    if (chunk.length) {
      this.chunks.push(chunk);
      this.length += chunk.length;
    }
  }
  /** Remove and return exactly n bytes, or null if not enough are buffered. */
  take(n) {
    if (this.length < n) return null;
    let out;
    if (this.chunks[0].length >= n) {
      out = this.chunks[0].subarray(0, n);
      if (this.chunks[0].length === n) this.chunks.shift();
      else this.chunks[0] = this.chunks[0].subarray(n);
    } else {
      out = Buffer.allocUnsafe(n);
      let off = 0;
      while (off < n) {
        const c = this.chunks[0];
        const k = Math.min(c.length, n - off);
        c.copy(out, off, 0, k);
        off += k;
        if (k === c.length) this.chunks.shift();
        else this.chunks[0] = c.subarray(k);
      }
    }
    this.length -= n;
    return out;
  }
  peek(n) {
    if (this.length < n) return null;
    const out = this.take(n);
    this.chunks.unshift(out);
    this.length += n;
    return out;
  }
}

export class VideoStreamParser {
  /**
   * @param {object} handlers
   * @param {(name:string)=>void} handlers.onDeviceName
   * @param {(codec:string)=>void} handlers.onCodec
   * @param {(s:{width:number,height:number,clientResized:boolean})=>void} handlers.onSession
   * @param {(p:{config:boolean,keyFrame:boolean,pts:bigint,data:Buffer})=>void} handlers.onPacket
   * @param {(err:Error)=>void} handlers.onError
   */
  constructor(handlers, { expectDeviceMeta = true } = {}) {
    this.h = handlers;
    this.q = new ByteQueue();
    this.state = expectDeviceMeta ? 'name' : 'codec';
    this.pending = null; // header of a media packet waiting for its payload
  }

  push(chunk) {
    this.q.push(chunk);
    for (;;) {
      if (this.state === 'name') {
        const b = this.q.take(64);
        if (!b) return;
        const end = b.indexOf(0);
        this.h.onDeviceName(b.subarray(0, end === -1 ? 64 : end).toString('utf8'));
        this.state = 'codec';
      } else if (this.state === 'codec') {
        const b = this.q.take(4);
        if (!b) return;
        const id = b.readUInt32BE(0);
        if (id === 0 || id === 1) {
          this.state = 'dead';
          this.h.onError(new Error(id === 0 ? 'The phone disabled the video stream' : 'The phone reported a video configuration error'));
          return;
        }
        const codec = CODECS[id];
        if (!codec) {
          this.state = 'dead';
          this.h.onError(new Error(`Unknown video codec id 0x${id.toString(16)}`));
          return;
        }
        this.h.onCodec(codec);
        this.state = 'header';
      } else if (this.state === 'header') {
        const b = this.q.take(12);
        if (!b) return;
        const hi = b.readUInt32BE(0);
        if (hi & 0x80000000) {
          this.h.onSession({ width: b.readUInt32BE(4), height: b.readUInt32BE(8), clientResized: (hi & 1) === 1 });
        } else {
          const flags = b.readBigUInt64BE(0);
          this.pending = {
            config: (flags & (1n << 62n)) !== 0n,
            keyFrame: (flags & (1n << 61n)) !== 0n,
            pts: flags & ((1n << 61n) - 1n),
            size: b.readUInt32BE(8),
          };
          this.state = 'payload';
        }
      } else if (this.state === 'payload') {
        const b = this.q.take(this.pending.size);
        if (!b) return;
        const { config, keyFrame, pts } = this.pending;
        this.pending = null;
        this.state = 'header';
        // Copy so the payload does not pin a larger socket buffer while in flight to the window.
        this.h.onPacket({ config, keyFrame, pts, data: Buffer.from(b) });
      } else {
        return;
      }
    }
  }
}

/**
 * Audio socket: codec id u32 (0 = the phone could not capture audio, 1 = error), then media
 * packets with the same 12-byte header as video (no session packets).
 */
export class AudioStreamParser {
  /**
   * @param {object} handlers
   * @param {(codec:string)=>void} handlers.onCodec
   * @param {(p:{config:boolean,pts:bigint,data:Buffer})=>void} handlers.onPacket
   * @param {(reason:string)=>void} handlers.onDisabled
   */
  constructor(handlers) {
    this.h = handlers;
    this.q = new ByteQueue();
    this.state = 'codec';
    this.pending = null;
  }

  push(chunk) {
    this.q.push(chunk);
    for (;;) {
      if (this.state === 'codec') {
        const b = this.q.take(4);
        if (!b) return;
        const id = b.readUInt32BE(0);
        const codec = AUDIO_CODECS[id];
        if (!codec) {
          this.state = 'dead';
          this.h.onDisabled(id === 0 ? 'The phone could not capture audio' : id === 1 ? 'Audio configuration error' : `Unknown audio codec 0x${id.toString(16)}`);
          return;
        }
        this.h.onCodec(codec);
        this.state = 'header';
      } else if (this.state === 'header') {
        const b = this.q.take(12);
        if (!b) return;
        const flags = b.readBigUInt64BE(0);
        this.pending = { config: (flags & (1n << 62n)) !== 0n, pts: flags & ((1n << 61n) - 1n), size: b.readUInt32BE(8) };
        this.state = 'payload';
      } else if (this.state === 'payload') {
        const b = this.q.take(this.pending.size);
        if (!b) return;
        const { config, pts } = this.pending;
        this.pending = null;
        this.state = 'header';
        this.h.onPacket({ config, pts, data: Buffer.from(b) });
      } else {
        return;
      }
    }
  }
}

export class DeviceMessageParser {
  /**
   * @param {object} handlers
   * @param {(text:string)=>void} handlers.onClipboard
   * @param {(sequence:bigint)=>void} [handlers.onAckClipboard]
   * @param {(err:Error)=>void} handlers.onError
   */
  constructor(handlers) {
    this.h = handlers;
    this.q = new ByteQueue();
    this.dead = false;
  }

  push(chunk) {
    this.q.push(chunk);
    while (!this.dead) {
      const t = this.q.peek(1);
      if (!t) return;
      const type = t[0];
      if (type === 0) {
        const head = this.q.peek(5);
        if (!head) return;
        const len = head.readUInt32BE(1);
        const all = this.q.take(5 + len);
        if (!all) return;
        this.h.onClipboard(all.subarray(5).toString('utf8'));
      } else if (type === 1) {
        const all = this.q.take(9);
        if (!all) return;
        this.h.onAckClipboard?.(all.readBigUInt64BE(1));
      } else if (type === 2) {
        const head = this.q.peek(5);
        if (!head) return;
        const all = this.q.take(5 + head.readUInt16BE(3));
        if (!all) return; // UHID output (e.g. keyboard LEDs): not used yet
      } else {
        this.dead = true;
        this.h.onError(new Error(`Unknown device message type ${type}`));
      }
    }
  }
}
